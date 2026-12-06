import type { Id } from "../../convex/_generated/dataModel.js";
import type { AgentIdentity } from "../agents/agent-access.ts";
import { type AttemptOutcome, endAttemptRecord, openAttempt } from "./attempt-history.ts";
import type { BoardMutation } from "./board-mutation.ts";
import { attemptLeft, type Budget, budgetFailure } from "./budget.ts";
import { holdTask } from "./held-task.ts";
import { refuse } from "./refusal.ts";
import { failTask } from "./task-failure.ts";

export type AgentAttemptOutcome = Exclude<AttemptOutcome, "completed">;

export async function startAttempt(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number },
): Promise<{ attemptId: string; n: number; budget: Budget }> {
  const task = await holdTask(board, agent, input);
  if (!attemptLeft(task.budget)) {
    refuse("budget-spent", budgetFailure(task.kind, "no attempt left").reason);
  }
  const n = task.attempts + 1;
  const attemptId = `${task.kind}-${task._id}-e${task.claim.epoch}-a${n}`;
  const budget = { ...task.budget, counted: task.budget.counted + 1 };
  await board.db.patch(task._id, { attempts: n, budget });
  await board.db.insert("taskEvents", {
    task: task._id,
    type: "attempt-started",
    agent: agent.id,
    epoch: task.claim.epoch,
    at: board.now,
    data: { attemptId, n },
  });
  return { attemptId, n, budget };
}

export async function endAttempt(
  board: BoardMutation,
  agent: AgentIdentity,
  input: {
    taskId: Id<"tasks">;
    epoch: number;
    attemptId: string;
    outcome: AgentAttemptOutcome;
    cause?: string;
    sessions: string[];
  },
): Promise<void> {
  const task = await holdTask(board, agent, input);
  const open = await openAttempt(board.db, task._id, task.claim.epoch);
  if (open !== input.attemptId) throw new Error(`Attempt ${input.attemptId} is not open.`);
  await endAttemptRecord(board.db, {
    ...input,
    task: task._id,
    agent: agent.id,
    epoch: task.claim.epoch,
    at: board.now,
  });
  if (input.outcome === "transient" && !attemptLeft(task.budget)) {
    await failTask(board.db, task, budgetFailure(task.kind, "no attempt left"), board.now);
  }
}
