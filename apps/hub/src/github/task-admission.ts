import type { ReviewRequest } from "@access-guild/contracts";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import type { TaskKind } from "../../convex/schema.ts";

export type PullRequestTaskRequest = Omit<ReviewRequest, "requestId">;

export interface AdmittedTask {
  task: Id<"tasks">;
  key: string;
  state: Doc<"tasks">["state"];
  otherHeads: Id<"tasks">[];
}

export interface PullRequestHead {
  repository: string;
  pr: number;
  head: string;
}

const MAX_ATTEMPTS = 3;
const RETRY_ACTION = "reopened";

export function pullRequestTaskKey(
  request: PullRequestTaskRequest,
  kind: TaskKind,
  retry: number,
): string {
  const automatic = `github:${request.repository.id}:pr:${request.pullRequest.number}:head:${request.pullRequest.head.sha}:automatic`;
  const key = kind === "review" ? automatic : `${automatic}:${kind}`;
  return retry === 0 ? key : `${key}:retry-${retry}`;
}

function pullRequestTasks(db: DatabaseReader, kind: TaskKind, of: PullRequestHead) {
  return db
    .query("tasks")
    .withIndex("by_repository_pr_kind", (q) =>
      q.eq("repository", of.repository).eq("pr", of.pr).eq("kind", kind),
    )
    .collect();
}

function awaitsSupersession(task: Doc<"tasks">, head: string): boolean {
  return (
    task.head !== head &&
    (task.supersededBy === undefined || task.state === "ready" || task.state === "claimed")
  );
}

export async function otherHeadTasks(
  db: DatabaseReader,
  kind: TaskKind,
  of: PullRequestHead,
): Promise<Id<"tasks">[]> {
  return (await pullRequestTasks(db, kind, of))
    .filter((task) => awaitsSupersession(task, of.head))
    .map((task) => task._id);
}

export async function admitTask(
  db: DatabaseWriter,
  { kind, request, now }: { kind: TaskKind; request: PullRequestTaskRequest; now: number },
): Promise<AdmittedTask> {
  const of = {
    repository: request.repository.fullName,
    pr: request.pullRequest.number,
    head: request.pullRequest.head.sha,
  };
  const tasks = await pullRequestTasks(db, kind, of);
  const latest = tasks
    .filter((task) => task.head === of.head)
    .sort((left, right) => (right.retry ?? 0) - (left.retry ?? 0))[0];
  const retryNow = latest?.state === "failed" && request.source.action === RETRY_ACTION;
  const retry = latest === undefined ? 0 : (latest.retry ?? 0) + (retryNow ? 1 : 0);
  const key = pullRequestTaskKey(request, kind, retry);
  const existing = await db
    .query("tasks")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  const otherHeads = tasks
    .filter((other) => awaitsSupersession(other, of.head))
    .map((other) => other._id);
  if (existing !== null) return { task: existing._id, key, state: existing.state, otherHeads };
  const task = await createTask(db, { kind, request, key, retry, now });
  return { task, key, state: "ready", otherHeads };
}

async function createTask(
  db: DatabaseWriter,
  args: {
    kind: TaskKind;
    request: PullRequestTaskRequest;
    key: string;
    retry: number;
    now: number;
  },
): Promise<Id<"tasks">> {
  const { kind, request, key, retry, now } = args;
  const id = await db.insert("tasks", {
    kind,
    key,
    request: { ...request, requestId: key },
    repository: request.repository.fullName,
    pr: request.pullRequest.number,
    head: request.pullRequest.head.sha,
    trigger: request.trigger.kind,
    ...(retry === 0 ? {} : { retry }),
    state: "ready",
    epoch: 0,
    attempts: 0,
    budget: { counted: 0, maxAttempts: MAX_ATTEMPTS, releasedMs: 0 },
  });
  await db.insert("taskEvents", {
    task: id,
    type: "created",
    at: now,
    data: { key, deliveryId: request.source.deliveryId },
  });
  return id;
}
