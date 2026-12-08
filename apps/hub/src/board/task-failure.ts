import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { AgentIdentity } from "../agents/agent-access.ts";
import { endAttemptRecord, openAttempt } from "./attempt-history.ts";
import type { BoardMutation } from "./board-mutation.ts";
import type { TaskFailure } from "./budget.ts";
import { holdTask } from "./held-task.ts";

export async function failHeldTask(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number; reason: string; marker?: "review-incomplete" },
): Promise<void> {
  const task = await holdTask(board, agent, input);
  const open = await openAttempt(board.db, task._id, task.claim.epoch);
  if (open !== null) {
    await endAttemptRecord(board.db, {
      task: task._id,
      agent: agent.id,
      epoch: task.claim.epoch,
      at: board.now,
      attemptId: open,
      outcome: "failed",
      cause: input.reason,
      sessions: [],
    });
  }
  const { reason, marker } = input;
  await failTask(board, task, marker === undefined ? { reason } : { reason, marker });
}

export async function failTask(
  board: BoardMutation,
  task: Doc<"tasks">,
  failure: TaskFailure,
): Promise<void> {
  await board.db.patch(task._id, { state: "failed", claim: undefined, failure });
  await board.db.insert("taskEvents", {
    task: task._id,
    type: "failed",
    ...holderOf(task),
    at: board.now,
    data: failure,
  });
  if (task.kind === "review") await board.scheduleReviewReaction(task._id, "failed");
}

function holderOf(task: Doc<"tasks">): { agent?: Id<"agents">; epoch?: number } {
  return task.claim === undefined ? {} : { agent: task.claim.agent, epoch: task.claim.epoch };
}
