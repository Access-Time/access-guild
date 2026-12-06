import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";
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
  await failTask(board.db, task, marker === undefined ? { reason } : { reason, marker }, board.now);
}

export async function failTask(
  db: DatabaseWriter,
  task: Doc<"tasks">,
  failure: TaskFailure,
  now: number,
): Promise<void> {
  await db.patch(task._id, { state: "failed", claim: undefined, failure });
  await db.insert("taskEvents", {
    task: task._id,
    type: "failed",
    ...holderOf(task),
    at: now,
    data: failure,
  });
}

function holderOf(task: Doc<"tasks">): { agent?: Id<"agents">; epoch?: number } {
  return task.claim === undefined ? {} : { agent: task.claim.agent, epoch: task.claim.epoch };
}
