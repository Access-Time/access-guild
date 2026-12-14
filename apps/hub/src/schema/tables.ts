import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  agentRole,
  agentStatus,
  budget,
  publicationCause,
  reviewSummary,
  supersededBy,
  taskKind,
  taskRequest,
  taskState,
} from "./board.ts";
import { delivered } from "./sources.ts";

const taskEventType = v.union(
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
    request: taskRequest,
    subjectKey: v.string(),
    version: v.string(),
    retry: v.optional(v.number()),
    state: taskState,
    claim: v.optional(v.object({ agent: v.id("agents"), until: v.number(), epoch: v.number() })),
    epoch: v.number(),
    attempts: v.number(),
    budget,
    supersededBy: v.optional(supersededBy),
    previousReview: v.optional(v.object({ task: v.id("tasks"), sha256: v.string() })),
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
    .index("by_subjectKey_kind", ["subjectKey", "kind"])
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
