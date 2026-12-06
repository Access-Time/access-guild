import { v } from "convex/values";
import { supersedeTasks as supersede } from "../src/github/supersession.ts";
import { admitTask as admit, otherHeadTasks as otherHeads } from "../src/github/task-admission.ts";
import { internal } from "./_generated/api.js";
import { internalMutation, internalQuery } from "./_generated/server.js";
import { reviewRequest, taskKind, taskState } from "./schema.ts";

const pullRequestTaskRequest = reviewRequest.omit("requestId");

export const admitTask = internalMutation({
  args: { kind: taskKind, request: pullRequestTaskRequest },
  returns: v.object({
    task: v.id("tasks"),
    key: v.string(),
    state: taskState,
    otherHeads: v.array(v.id("tasks")),
  }),
  handler: (ctx, { kind, request }) => admit(ctx.db, { kind, request, now: Date.now() }),
});

export const otherHeadTasks = internalQuery({
  args: { kind: taskKind, repository: v.string(), pr: v.number(), head: v.string() },
  returns: v.array(v.id("tasks")),
  handler: (ctx, { kind, ...of }) => otherHeads(ctx.db, kind, of),
});

export const supersedeTasks = internalMutation({
  args: {
    kind: taskKind,
    tasks: v.array(v.id("tasks")),
    head: v.string(),
    scope: v.object({
      installationId: v.number(),
      repositoryId: v.number(),
      repository: v.string(),
      pr: v.number(),
    }),
  },
  returns: v.array(v.id("tasks")),
  handler: async (ctx, { kind, tasks, head, scope }) => {
    const superseded = await supersede(ctx.db, { kind, tasks, head, now: Date.now() });
    if (kind === "review" && superseded.length > 0) {
      await ctx.scheduler.runAfter(0, internal.github.dismissObsoleteApprovals, { scope, head });
    }
    return superseded;
  },
});
