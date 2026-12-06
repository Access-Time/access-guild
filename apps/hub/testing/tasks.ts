import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";
import type { Doc, Id } from "../convex/_generated/dataModel.js";
import type { TaskKind } from "../convex/schema.ts";
import type { HubTest } from "./hub.ts";

let sequence = 0;

export function reviewRequest(
  overrides: { kind?: TaskKind; head?: string; number?: number } = {},
): ReviewRequest {
  sequence += 1;
  const head = overrides.head ?? sequence.toString(16).padStart(40, "a");
  const number = overrides.number ?? sequence;
  const suffix = overrides.kind === "explain" ? ":explain" : "";
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:1:pr:${number}:head:${head}:automatic${suffix}`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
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
  };
}

export type TaskSeed = Partial<Omit<Doc<"tasks">, "_id" | "_creationTime">> & { kind: TaskKind };

export function seedTask(t: HubTest, seed: TaskSeed): Promise<Id<"tasks">> {
  const request = seed.request ?? reviewRequest({ kind: seed.kind });
  return t.run((ctx) =>
    ctx.db.insert("tasks", {
      key: request.requestId,
      request,
      repository: request.repository.fullName,
      pr: request.pullRequest.number,
      head: request.pullRequest.head.sha,
      trigger: request.trigger.kind,
      state: "ready",
      epoch: 0,
      attempts: 0,
      budget: { counted: 0, maxAttempts: 3, releasedMs: 0 },
      ...seed,
    }),
  );
}
