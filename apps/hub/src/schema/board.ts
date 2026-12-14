import { AGENT_ROLES, TASK_KINDS, type TaskKind } from "@access-guild/contracts/agent-roles";
import { TASK_REQUEST_SCHEMA } from "@access-guild/contracts/task-request";
import { v } from "convex/values";
import { subject } from "./sources.ts";

export const taskKind = v.union(...TASK_KINDS.map((kind) => v.literal(kind)));

export const agentRole = v.union(...AGENT_ROLES.map((role) => v.literal(role)));

export const agentStatus = v.union(v.literal("active"), v.literal("revoked"));

export const taskState = v.union(
  v.literal("ready"),
  v.literal("claimed"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
);

export const taskRequest = v.object({
  schema: v.literal(TASK_REQUEST_SCHEMA),
  requestId: v.string(),
  trigger: v.union(
    v.object({ kind: v.literal("automatic") }),
    v.object({ kind: v.literal("manual"), commentId: v.number(), sender: v.string() }),
  ),
  subject,
});

export const taskRequestDraft = taskRequest.omit("requestId");

export const supersededBy = v.object({ version: v.string(), task: v.optional(v.id("tasks")) });

export const budget = v.object({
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

const SUMMARYLESS_KINDS = TASK_KINDS.filter(
  (kind): kind is Exclude<TaskKind, "review"> => kind !== "review",
);

export const completionSummary = v.union(
  v.object({ kind: v.literal("review"), ...reviewSummary.fields }),
  v.object({ kind: v.union(...SUMMARYLESS_KINDS.map((kind) => v.literal(kind))) }),
);

export const publicationCause = v.union(
  v.literal("authority"),
  v.literal("report"),
  v.literal("stale"),
  v.literal("config"),
  v.literal("permission"),
  v.literal("refused"),
  v.literal("unavailable"),
);

const findingLocation = v.object({
  path: v.string(),
  line: v.optional(v.number()),
  endLine: v.optional(v.number()),
});

export const previousReview = v.object({
  headSha: v.string(),
  url: v.string(),
  findings: v.array(
    v.object({
      id: v.string(),
      axis: v.union(v.literal("standards"), v.literal("spec")),
      severity: v.union(v.literal("blocking"), v.literal("note")),
      title: v.string(),
      detail: v.string(),
      location: v.optional(findingLocation),
    }),
  ),
});

export const previousReviewSource = v.object({
  report: v.id("_storage"),
  sha256: v.string(),
  url: v.string(),
});
