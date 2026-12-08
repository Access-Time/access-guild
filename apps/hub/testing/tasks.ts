import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { GITHUB_PULL_REQUEST } from "@access-guild/contracts/subjects/github-pull-request";
import { TASK_REQUEST_SCHEMA, type TaskRequest } from "@access-guild/contracts/task-request";
import type { Doc, Id } from "../convex/_generated/dataModel.js";
import { subjectIdentity } from "../src/board/subject-identity.ts";
import type { HubTest } from "./hub.ts";

let sequence = 0;

export function taskRequest(
  overrides: { kind?: TaskKind; head?: string; number?: number } = {},
): TaskRequest {
  sequence += 1;
  const head = overrides.head ?? sequence.toString(16).padStart(40, "a");
  const number = overrides.number ?? sequence;
  const suffix = overrides.kind === "explain" ? ":explain" : "";
  return {
    schema: TASK_REQUEST_SCHEMA,
    requestId: `github:1:pr:${number}@${head}:automatic${suffix}`,
    trigger: { kind: "automatic" },
    subject: {
      source: GITHUB_PULL_REQUEST,
      webhook: {
        event: "pull_request",
        action: "opened",
        deliveryId: `delivery-${sequence}`,
        installationId: 3,
        receivedAt: "2026-11-23T10:00:00.000Z",
      },
      repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
      pullRequest: {
        number,
        url: `https://github.com/acme/web/pull/${number}`,
        head: { sha: head, ref: "feature", repositoryFullName: "acme/web" },
        base: { sha: "b".repeat(40), ref: "main" },
        fromFork: false,
        checkoutRef: `refs/pull/${number}/head`,
      },
      requirements: [],
    },
  };
}

export type TaskSeed = Partial<Omit<Doc<"tasks">, "_id" | "_creationTime">> & { kind: TaskKind };

export function seedTask(t: HubTest, seed: TaskSeed): Promise<Id<"tasks">> {
  const request = seed.request ?? taskRequest({ kind: seed.kind });
  const { subjectKey, version } = subjectIdentity(request.subject);
  return t.run((ctx) =>
    ctx.db.insert("tasks", {
      key: request.requestId,
      request,
      subjectKey,
      version,
      state: "ready",
      epoch: 0,
      attempts: 0,
      budget: { counted: 0, maxAttempts: 3, releasedMs: 0 },
      ...seed,
    }),
  );
}
