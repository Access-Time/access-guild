import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader } from "../../convex/_generated/server.js";
import { type AgentIdentity, checkTaskRole } from "../agents/agent-access.ts";
import type { BoardMutation } from "./board-mutation.ts";
import { budgetFailure, deadlinePassed, spentBudget } from "./budget.ts";
import { refuse } from "./refusal.ts";

export type Claim = NonNullable<Doc<"tasks">["claim"]>;
export type HeldTask = Doc<"tasks"> & { claim: Claim };

export async function holdTask(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number },
): Promise<HeldTask> {
  const task = await taskById(board.db, input.taskId);
  checkTaskRole(agent, task.kind);
  if (task.state === "canceled") refuse("claim-lost", "the task was canceled");
  if (task.state === "failed" && task.epoch === input.epoch) {
    const spent = spentBudget(task.budget, board.now);
    if (spent !== undefined) refuse("budget-spent", budgetFailure(task.kind, spent).reason);
  }
  const { claim } = task;
  if (task.state !== "claimed" || claim === undefined || claim.agent !== agent.id) {
    refuse("claim-lost", "this machine key does not hold the task");
  }
  if (claim.epoch !== input.epoch) {
    refuse("claim-lost", `epoch ${input.epoch} is not the current epoch`);
  }
  if (deadlinePassed(task.budget, board.now)) {
    refuse("budget-spent", budgetFailure(task.kind, "the deadline passed").reason);
  }
  if (claim.until <= board.now) refuse("claim-lost", "the lease ran out");
  return { ...task, claim };
}

export async function taskById(db: DatabaseReader, taskId: Id<"tasks">): Promise<Doc<"tasks">> {
  const task = await db.get(taskId);
  if (task === null) throw new Error(`No task ${taskId}.`);
  return task;
}
