import type { Scheduler } from "convex/server";
import { v } from "convex/values";
import {
  DELIVERY_GUARD_MS,
  endDelivery as end,
  guardDelivery as guard,
  type Publisher,
  startDelivery as start,
} from "../src/publisher/delivery-attempts.ts";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server.js";
import { delivered, publicationCause, reviewRequest, taskKind, taskState } from "./schema.ts";

export async function scheduleDelivery(
  scheduler: Scheduler,
  taskId: Id<"tasks">,
  deliveryAttempt: number,
  delayMs: number,
): Promise<void> {
  await scheduler.runAfter(delayMs, internal.publisher.deliver, { taskId, deliveryAttempt });
  await scheduler.runAfter(delayMs + DELIVERY_GUARD_MS, internal.publications.guardDelivery, {
    taskId,
    deliveryAttempt,
  });
}

function publisher(ctx: MutationCtx): Publisher {
  return {
    db: ctx.db,
    now: Date.now(),
    scheduleDelivery: (taskId, deliveryAttempt, delayMs) =>
      scheduleDelivery(ctx.scheduler, taskId, deliveryAttempt, delayMs),
  };
}

const deliveryAttempt = { taskId: v.id("tasks"), deliveryAttempt: v.number() };

export const startDelivery = internalMutation({
  args: deliveryAttempt,
  returns: v.union(
    v.object({
      status: v.literal("started"),
      task: v.object({
        taskId: v.id("tasks"),
        kind: taskKind,
        request: reviewRequest,
        result: v.object({ sha256: v.string(), attempt: v.string() }),
        report: v.id("_storage"),
        supersededBy: v.optional(v.object({ head: v.string(), task: v.optional(v.id("tasks")) })),
      }),
    }),
    v.object({ status: v.literal("skipped"), reason: v.string() }),
  ),
  handler: (ctx, { taskId, deliveryAttempt }) =>
    start({ db: ctx.db, now: Date.now() }, taskId, deliveryAttempt),
});

const deliveryOutcome = v.union(
  v.object({ status: v.literal("published"), delivered }),
  v.object({
    status: v.union(v.literal("withheld"), v.literal("failed")),
    cause: publicationCause,
    reason: v.string(),
  }),
  v.object({ status: v.literal("unavailable"), reason: v.string() }),
);

export const endDelivery = internalMutation({
  args: { ...deliveryAttempt, outcome: deliveryOutcome },
  returns: v.null(),
  handler: async (ctx, { taskId, deliveryAttempt, outcome }) => {
    await end(publisher(ctx), taskId, deliveryAttempt, outcome);
    return null;
  },
});

export const guardDelivery = internalMutation({
  args: deliveryAttempt,
  returns: v.null(),
  handler: async (ctx, { taskId, deliveryAttempt }) => {
    await guard(publisher(ctx), taskId, deliveryAttempt);
    return null;
  },
});

export const reactionTarget = internalQuery({
  args: { taskId: v.id("tasks") },
  returns: v.union(
    v.object({
      taskId: v.id("tasks"),
      kind: taskKind,
      state: taskState,
      request: reviewRequest,
      supersededBy: v.optional(v.object({ head: v.string(), task: v.optional(v.id("tasks")) })),
    }),
    v.null(),
  ),
  handler: async (ctx, { taskId }) => {
    const task = await ctx.db.get(taskId);
    if (task === null) return null;
    return {
      taskId,
      kind: task.kind,
      state: task.state,
      request: task.request,
      ...(task.supersededBy === undefined ? {} : { supersededBy: task.supersededBy }),
    };
  },
});
