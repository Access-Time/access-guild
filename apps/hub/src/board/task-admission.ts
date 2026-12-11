import type { TaskKind } from "@access-guild/contracts/agent-roles";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import { deadlineOf } from "./budget.ts";
import { type SubjectVersion, subjectIdentity } from "./subject-identity.ts";

export type TaskRequestDraft = Omit<TaskRequest, "requestId">;

export interface AdmittedTask {
  task: Id<"tasks">;
  key: string;
  state: Doc<"tasks">["state"];
  otherVersions: Id<"tasks">[];
}

const MAX_ATTEMPTS = 3;

export function taskKey(request: TaskRequestDraft, kind: TaskKind, retry: number): string {
  const { subjectKey, version } = subjectIdentity(request.subject);
  const trigger =
    request.trigger.kind === "manual"
      ? `manual:${request.trigger.commentId}`
      : request.trigger.kind;
  const base = `${subjectKey}@${version}:${trigger}`;
  const key = kind === "review" ? base : `${base}:${kind}`;
  return retry === 0 ? key : `${key}:retry-${retry}`;
}

export function subjectTasks(db: DatabaseReader, kind: TaskKind, subjectKey: string) {
  return db
    .query("tasks")
    .withIndex("by_subjectKey_kind", (q) => q.eq("subjectKey", subjectKey).eq("kind", kind))
    .collect();
}

function awaitsSupersession(task: Doc<"tasks">, version: string): boolean {
  return (
    task.version !== version &&
    (task.supersededBy === undefined || task.state === "ready" || task.state === "claimed")
  );
}

export async function otherVersionTasks(
  db: DatabaseReader,
  kind: TaskKind,
  of: SubjectVersion,
): Promise<Id<"tasks">[]> {
  return (await subjectTasks(db, kind, of.subjectKey))
    .filter((task) => awaitsSupersession(task, of.version))
    .map((task) => task._id);
}

export async function admitTask(
  db: DatabaseWriter,
  { kind, request, now }: { kind: TaskKind; request: TaskRequestDraft; now: number },
): Promise<AdmittedTask> {
  const identity = subjectIdentity(request.subject);
  const tasks = await subjectTasks(db, kind, identity.subjectKey);
  const versionTasks = tasks.filter((task) => task.version === identity.version);
  const newest = [...versionTasks].sort(
    (left, right) => right._creationTime - left._creationTime,
  )[0];
  const retryNow = newest?.state === "failed" && identity.asksRetry;
  const retryChain = versionTasks
    .filter((task) => task.request.trigger.kind === request.trigger.kind)
    .map((task) => task.retry ?? 0);
  const retry = retryChain.length === 0 ? 0 : Math.max(...retryChain) + (retryNow ? 1 : 0);
  const key = taskKey(request, kind, retry);
  const existing = await db
    .query("tasks")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  const otherVersions = tasks
    .filter((other) => awaitsSupersession(other, identity.version))
    .map((other) => other._id);
  if (existing !== null) return { task: existing._id, key, state: existing.state, otherVersions };
  const openReview =
    kind === "review"
      ? versionTasks.find((task) => task.state === "ready" || task.state === "claimed")
      : undefined;
  if (openReview !== undefined) {
    return { task: openReview._id, key: openReview.key, state: openReview.state, otherVersions };
  }
  const id = await db.insert("tasks", {
    kind,
    key,
    request: { ...request, requestId: key },
    subjectKey: identity.subjectKey,
    version: identity.version,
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
    data: { key, deliveryId: identity.deliveryId },
  });
  return { task: id, key, state: "ready", otherVersions };
}

export type OpenTask =
  | { task: Id<"tasks">; state: "ready" }
  | { task: Id<"tasks">; state: "claimed"; startedAt?: number; deadline?: number };

export type ManualTaskAdmission = { admitted: AdmittedTask } | { open: OpenTask };

function openTask(task: Doc<"tasks">): OpenTask | undefined {
  if (task.state === "ready") return { task: task._id, state: "ready" };
  if (task.state !== "claimed") return undefined;
  const deadline = deadlineOf(task.budget);
  return {
    task: task._id,
    state: "claimed",
    ...(task.budget.startedAt === undefined ? {} : { startedAt: task.budget.startedAt }),
    ...(deadline === undefined ? {} : { deadline }),
  };
}

export async function admitManualTask(
  db: DatabaseWriter,
  { kind, request, now }: { kind: TaskKind; request: TaskRequestDraft; now: number },
): Promise<ManualTaskAdmission> {
  const identity = subjectIdentity(request.subject);
  const key = taskKey(request, kind, 0);
  const sameCommand = await db
    .query("tasks")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  if (sameCommand === null) {
    const open = (await subjectTasks(db, kind, identity.subjectKey))
      .filter((task) => task.version === identity.version)
      .map(openTask)
      .find((task) => task !== undefined);
    if (open !== undefined) return { open };
  }
  return { admitted: await admitTask(db, { kind, request, now }) };
}
