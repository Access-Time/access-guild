import { defineSchema, defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

export const taskKind = v.union(v.literal("review"), v.literal("explain"));
export type TaskKind = Infer<typeof taskKind>;

export const agentRole = v.union(v.literal("reviewer"), v.literal("explainer"));

export const agentStatus = v.union(v.literal("active"), v.literal("revoked"));

export const taskState = v.union(
  v.literal("ready"),
  v.literal("claimed"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
);

const requirementReference = v.union(
  v.object({
    kind: v.literal("issue"),
    repository: v.string(),
    number: v.number(),
    url: v.string(),
  }),
  v.object({ kind: v.literal("link"), url: v.string() }),
);

export const reviewRequest = v.object({
  schema: v.literal("access-guild.review-request/v1"),
  requestId: v.string(),
  trigger: v.object({ kind: v.literal("automatic") }),
  source: v.object({
    kind: v.literal("github-webhook"),
    event: v.literal("pull_request"),
    action: v.string(),
    deliveryId: v.string(),
    installationId: v.number(),
    receivedAt: v.string(),
  }),
  repository: v.object({ id: v.number(), fullName: v.string(), url: v.string() }),
  pullRequest: v.object({
    number: v.number(),
    url: v.string(),
    head: v.object({
      sha: v.string(),
      ref: v.string(),
      repositoryFullName: v.union(v.string(), v.null()),
    }),
    base: v.object({ sha: v.string(), ref: v.string() }),
    fromFork: v.boolean(),
    checkoutRef: v.string(),
  }),
  requirements: v.array(requirementReference),
});

const budget = v.object({
  deadlineMs: v.optional(v.number()),
  startedAt: v.optional(v.number()),
  counted: v.number(),
  maxAttempts: v.number(),
  releasedMs: v.number(),
  releasedAt: v.optional(v.number()),
});

export const reviewSummary = v.object({
  verdict: v.union(v.literal("PASS"), v.literal("FAIL"), v.literal("INCOMPLETE")),
  confidence: v.number(),
  findings: v.array(v.object({ severity: v.string(), count: v.number() })),
});

export const publicationCause = v.union(
  v.literal("authority"),
  v.literal("report"),
  v.literal("stale"),
  v.literal("config"),
  v.literal("permission"),
  v.literal("github"),
  v.literal("unavailable"),
);

export const delivered = v.union(
  v.object({
    review: v.object({
      id: v.number(),
      url: v.string(),
      commitId: v.string(),
      inlineComments: v.number(),
      summaryOnlyFindings: v.number(),
    }),
  }),
  v.object({
    walkthrough: v.object({ commentId: v.number(), url: v.string(), updated: v.boolean() }),
  }),
);

export const taskEventType = v.union(
  v.literal("created"),
  v.literal("claimed"),
  v.literal("attempt-started"),
  v.literal("attempt-ended"),
  v.literal("released"),
  v.literal("lease-expired"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
  v.literal("superseded"),
  v.literal("publication-pending"),
  v.literal("delivery-started"),
  v.literal("delivery-ended"),
  v.literal("published"),
  v.literal("withheld"),
  v.literal("publication-failed"),
);

export default defineSchema({
  tasks: defineTable({
    kind: taskKind,
    key: v.string(),
    request: reviewRequest,
    repository: v.string(),
    pr: v.number(),
    head: v.string(),
    trigger: v.string(),
    retry: v.optional(v.number()),
    state: taskState,
    claim: v.optional(v.object({ agent: v.id("agents"), until: v.number(), epoch: v.number() })),
    epoch: v.number(),
    attempts: v.number(),
    budget,
    supersededBy: v.optional(v.object({ head: v.string(), task: v.optional(v.id("tasks")) })),
    failure: v.optional(
      v.object({ reason: v.string(), marker: v.optional(v.literal("review-incomplete")) }),
    ),
    result: v.optional(
      v.object({
        report: v.id("_storage"),
        sha256: v.string(),
        attempt: v.string(),
        epoch: v.number(),
        review: v.optional(reviewSummary),
      }),
    ),
    publication: v.optional(
      v.object({
        status: v.union(
          v.literal("pending"),
          v.literal("published"),
          v.literal("withheld"),
          v.literal("failed"),
        ),
        deliveryAttempts: v.number(),
        cause: v.optional(publicationCause),
        reason: v.optional(v.string()),
        delivered: v.optional(delivered),
      }),
    ),
  })
    .index("by_key", ["key"])
    .index("by_kind_state", ["kind", "state"])
    .index("by_repository_pr_kind", ["repository", "pr", "kind"])
    .index("by_report", ["result.report"]),
  agents: defineTable({
    machine: v.string(),
    role: agentRole,
    keyHash: v.string(),
    status: agentStatus,
    createdAt: v.number(),
    seenAt: v.optional(v.number()),
  }).index("by_keyHash", ["keyHash"]),
  publications: defineTable({
    task: v.id("tasks"),
    epoch: v.number(),
    attempt: v.number(),
    status: v.union(
      v.literal("started"),
      v.literal("published"),
      v.literal("withheld"),
      v.literal("unavailable"),
      v.literal("failed"),
    ),
    at: v.number(),
    endedAt: v.optional(v.number()),
  }).index("by_task_epoch_attempt", ["task", "epoch", "attempt"]),
  taskEvents: defineTable({
    task: v.id("tasks"),
    type: taskEventType,
    agent: v.optional(v.id("agents")),
    epoch: v.optional(v.number()),
    at: v.number(),
    data: v.optional(v.record(v.string(), v.any())),
  }).index("by_task", ["task"]),
});
