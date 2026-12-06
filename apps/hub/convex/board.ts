import { v } from "convex/values";
import { checkAgentAccess, recordAgentAccess } from "../src/agents/agent-access.ts";
import { endAttempt as end, startAttempt as start } from "../src/board/attempts.ts";
import type { BoardMutation } from "../src/board/board-mutation.ts";
import { DEFAULT_LEASE_MS } from "../src/board/budget.ts";
import { claimTask, nextClaimable as next, renewLease } from "../src/board/claims.ts";
import {
  type CompletionTarget,
  completeTask,
  completionTarget as target,
} from "../src/board/completion.ts";
import { holdTask } from "../src/board/held-task.ts";
import { expireLease as expire } from "../src/board/lease-expiry.ts";
import { releaseTask } from "../src/board/release.ts";
import { checkReport } from "../src/board/report-check.ts";
import { deleteUnusedReports as deleteUnused } from "../src/board/report-cleanup.ts";
import { failHeldTask } from "../src/board/task-failure.ts";
import { internal } from "./_generated/api.js";
import {
  action,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server.js";
import { scheduleDelivery } from "./publications.ts";
import { agentRole, reviewRequest, reviewSummary, taskKind, taskState } from "./schema.ts";

const budget = v.object({
  deadlineMs: v.optional(v.number()),
  startedAt: v.optional(v.number()),
  counted: v.number(),
  maxAttempts: v.number(),
  releasedMs: v.number(),
  releasedAt: v.optional(v.number()),
});

function boardMutation(ctx: MutationCtx): BoardMutation {
  return {
    db: ctx.db,
    now: Date.now(),
    scheduleLeaseExpiry: async (taskId, epoch, until) => {
      await ctx.scheduler.runAt(until, internal.board.expireLease, { taskId, epoch });
    },
    schedulePublication: (taskId) => scheduleDelivery(ctx.scheduler, taskId, 1, 0),
    scheduleReviewReaction: async (taskId, trigger) => {
      await ctx.scheduler.runAfter(0, internal.publisher.reactToReviewTask, { taskId, trigger });
    },
  };
}

export const whoami = query({
  args: { machineKey: v.string() },
  returns: v.object({ machine: v.string(), role: agentRole }),
  handler: async (ctx, { machineKey }) => {
    const agent = await checkAgentAccess(ctx.db, machineKey);
    return { machine: agent.machine, role: agent.role };
  },
});

export const nextClaimable = query({
  args: { machineKey: v.string() },
  returns: v.union(v.id("tasks"), v.null()),
  handler: async (ctx, { machineKey }) => next(ctx.db, await checkAgentAccess(ctx.db, machineKey)),
});

export const claim = mutation({
  args: {
    machineKey: v.string(),
    taskId: v.id("tasks"),
    leaseMs: v.optional(v.number()),
    deadlineMs: v.number(),
  },
  returns: v.union(
    v.object({
      status: v.literal("claimed"),
      epoch: v.number(),
      until: v.number(),
      request: reviewRequest,
      budget,
      attempts: v.number(),
    }),
    v.object({ status: v.literal("already-claimed") }),
    v.object({ status: v.literal("not-claimable"), state: taskState }),
  ),
  handler: async (ctx, { machineKey, taskId, leaseMs, deadlineMs }) => {
    const board = boardMutation(ctx);
    const agent = await recordAgentAccess(ctx.db, machineKey, board.now);
    return claimTask(board, agent, { taskId, leaseMs: leaseMs ?? DEFAULT_LEASE_MS, deadlineMs });
  },
});

const heldTask = { machineKey: v.string(), taskId: v.id("tasks"), epoch: v.number() };

export const startAttempt = mutation({
  args: heldTask,
  returns: v.object({ attemptId: v.string(), n: v.number(), budget }),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    return start(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
  },
});

export const endAttempt = mutation({
  args: {
    ...heldTask,
    attemptId: v.string(),
    outcome: v.union(
      v.literal("transient"),
      v.literal("released"),
      v.literal("failed"),
      v.literal("lost"),
    ),
    cause: v.optional(v.string()),
    sessions: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    await end(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
    return null;
  },
});

export const renew = mutation({
  args: { ...heldTask, leaseMs: v.number() },
  returns: v.object({ until: v.number() }),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    return renewLease(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
  },
});

export const release = mutation({
  args: {
    ...heldTask,
    reason: v.string(),
    cause: v.union(v.literal("transient"), v.literal("paused")),
  },
  returns: v.null(),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    await releaseTask(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
    return null;
  },
});

export const fail = mutation({
  args: { ...heldTask, reason: v.string(), marker: v.optional(v.literal("review-incomplete")) },
  returns: v.null(),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    await failHeldTask(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
    return null;
  },
});

export const uploadUrl = mutation({
  args: heldTask,
  returns: v.string(),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    await holdTask(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
    return ctx.storage.generateUploadUrl();
  },
});

const completion = {
  ...heldTask,
  attemptId: v.string(),
  storageId: v.id("_storage"),
  sha256: v.string(),
};

export const complete = action({
  args: {
    ...completion,
    summary: v.union(
      v.object({ kind: v.literal("review"), ...reviewSummary.fields }),
      v.object({ kind: v.literal("explain") }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { summary, ...input }): Promise<null> => {
    const found: CompletionTarget = await ctx.runQuery(internal.board.completionTarget, input);
    if (found.status === "completed") return null;
    const checked = await checkReport(await ctx.storage.get(input.storageId), {
      ...input,
      kind: found.kind,
      request: found.request,
      summary,
    });
    await ctx.runMutation(internal.board.recordCompletion, { ...input, ...checked });
    return null;
  },
});

export const completionTarget = internalQuery({
  args: completion,
  returns: v.union(
    v.object({ status: v.literal("completed") }),
    v.object({ status: v.literal("held"), kind: taskKind, request: reviewRequest }),
  ),
  handler: async (ctx, { machineKey, ...input }) => {
    const agent = await checkAgentAccess(ctx.db, machineKey);
    return target({ db: ctx.db, now: Date.now() }, agent, input);
  },
});

export const recordCompletion = internalMutation({
  args: { ...completion, sessions: v.array(v.string()), review: v.optional(reviewSummary) },
  returns: v.null(),
  handler: async (ctx, { machineKey, ...input }) => {
    const board = boardMutation(ctx);
    await completeTask(board, await recordAgentAccess(ctx.db, machineKey, board.now), input);
    return null;
  },
});

export const heldRepository = internalQuery({
  args: heldTask,
  returns: v.object({
    machine: v.string(),
    role: agentRole,
    repository: reviewRequest.fields.repository,
  }),
  handler: async (ctx, { machineKey, ...input }) => {
    const agent = await checkAgentAccess(ctx.db, machineKey);
    const task = await holdTask({ db: ctx.db, now: Date.now() }, agent, input);
    return { machine: agent.machine, role: agent.role, repository: task.request.repository };
  },
});

export const expireLease = internalMutation({
  args: { taskId: v.id("tasks"), epoch: v.number() },
  returns: v.null(),
  handler: async (ctx, { taskId, epoch }) => {
    await expire(boardMutation(ctx), taskId, epoch);
    return null;
  },
});

export const deleteUnusedReports = internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const next = await deleteUnused(ctx.db, ctx.storage, {
      now: Date.now(),
      cursor: cursor ?? null,
    });
    if (next !== null) {
      await ctx.scheduler.runAfter(0, internal.board.deleteUnusedReports, { cursor: next });
    }
    return null;
  },
});
