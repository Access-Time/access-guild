import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { api } from "../convex/_generated/api.js";
import type { Id } from "../convex/_generated/dataModel.js";
import type { TaskKind } from "../convex/schema.ts";
import { type HubTest, machineKeyFor } from "./hub.ts";
import { seedTask, type TaskSeed } from "./tasks.ts";

export const MINUTE = 60_000;

const ROLES: Record<TaskKind, AgentRole> = { review: "reviewer", explain: "explainer" };

export type HeldTask = {
  taskId: Id<"tasks">;
  epoch: number;
  until: number;
  machineKey: string;
  agent: Id<"agents">;
};

export async function heldTask(
  t: HubTest,
  seed: TaskSeed,
  claim: { leaseMs?: number; deadlineMs?: number; machine?: string } = {},
): Promise<HeldTask> {
  const { agent, key } = await machineKeyFor(t, claim.machine ?? "laptop", ROLES[seed.kind]);
  const taskId = await seedTask(t, seed);
  return claimAs(t, { taskId, machineKey: key, agent }, claim);
}

export async function claimAs(
  t: HubTest,
  holder: { taskId: Id<"tasks">; machineKey: string; agent: Id<"agents"> },
  claim: { leaseMs?: number; deadlineMs?: number } = {},
): Promise<HeldTask> {
  const answer = await t.mutation(api.board.claim, {
    machineKey: holder.machineKey,
    taskId: holder.taskId,
    leaseMs: claim.leaseMs ?? 5 * MINUTE,
    deadlineMs: claim.deadlineMs ?? 20 * MINUTE,
  });
  if (answer.status !== "claimed") throw new Error(`expected a claim, got ${answer.status}`);
  return { ...holder, epoch: answer.epoch, until: answer.until };
}

export function storedTask(t: HubTest, taskId: Id<"tasks">) {
  return t.run(async (ctx) => {
    const task = await ctx.db.get(taskId);
    if (task === null) throw new Error(`no task ${taskId}`);
    return task;
  });
}

export async function taskEvents(t: HubTest, taskId: Id<"tasks">) {
  const events = await t.run((ctx) =>
    ctx.db
      .query("taskEvents")
      .withIndex("by_task", (q) => q.eq("task", taskId))
      .collect(),
  );
  return events.map(({ type, agent, epoch, data }) => ({ type, agent, epoch, data }));
}
