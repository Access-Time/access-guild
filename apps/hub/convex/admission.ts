import { v } from "convex/values";
import { supersedeTasks as supersede } from "../src/board/supersession.ts";
import {
  admitTask as admit,
  admitManualTask as admitManual,
  otherVersionTasks as otherVersions,
} from "../src/board/task-admission.ts";
import { taskKind, taskRequestDraft, taskState } from "../src/schema/board.ts";
import { internalMutation, internalQuery } from "./_generated/server.js";

const admittedTask = v.object({
  task: v.id("tasks"),
  key: v.string(),
  state: taskState,
  otherVersions: v.array(v.id("tasks")),
});

export const admitTask = internalMutation({
  args: { kind: taskKind, request: taskRequestDraft },
  returns: admittedTask,
  handler: (ctx, { kind, request }) => admit(ctx.db, { kind, request, now: Date.now() }),
});

export const admitManualTask = internalMutation({
  args: { kind: taskKind, request: taskRequestDraft },
  returns: v.union(
    v.object({ admitted: admittedTask }),
    v.object({
      open: v.union(
        v.object({ task: v.id("tasks"), state: v.literal("ready") }),
        v.object({
          task: v.id("tasks"),
          state: v.literal("claimed"),
          startedAt: v.optional(v.number()),
          deadline: v.optional(v.number()),
        }),
      ),
    }),
  ),
  handler: (ctx, { kind, request }) => admitManual(ctx.db, { kind, request, now: Date.now() }),
});

export const otherVersionTasks = internalQuery({
  args: { kind: taskKind, subjectKey: v.string(), version: v.string() },
  returns: v.array(v.id("tasks")),
  handler: (ctx, { kind, ...of }) => otherVersions(ctx.db, kind, of),
});

export const supersedeTasks = internalMutation({
  args: { kind: taskKind, tasks: v.array(v.id("tasks")), version: v.string() },
  returns: v.array(v.id("tasks")),
  handler: (ctx, { kind, tasks, version }) =>
    supersede(ctx.db, { kind, tasks, version, now: Date.now() }),
});
