import { v } from "convex/values";
import { checkAgentAccess, recordAgentAccess } from "../src/agents/agent-access.ts";
import { endAttempt as end, startAttempt as start } from "../src/board/attempts.ts";
import type { BoardMutation } from "../src/board/board-mutation.ts";
import { DEFAULT_LEASE_MS } from "../src/board/budget.ts";
import { claimTask, nextClaimable as next, renewLease } from "../src/board/claims.ts";
import { expireLease as expire } from "../src/board/lease-expiry.ts";
import { releaseTask } from "../src/board/release.ts";
import { failHeldTask } from "../src/board/task-failure.ts";
import { internal } from "./_generated/api.js";
import { internalMutation, type MutationCtx, mutation, query } from "./_generated/server.js";
import { agentRole, reviewRequest, taskState } from "./schema.ts";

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

export const expireLease = internalMutation({
  args: { taskId: v.id("tasks"), epoch: v.number() },
  returns: v.null(),
  handler: async (ctx, { taskId, epoch }) => {
    await expire(ctx.db, taskId, epoch, Date.now());
    return null;
  },
});
