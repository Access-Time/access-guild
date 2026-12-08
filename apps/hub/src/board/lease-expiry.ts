import type { Id } from "../../convex/_generated/dataModel.js";
import { endAttemptRecord, openAttempt } from "./attempt-history.ts";
import type { BoardMutation } from "./board-mutation.ts";
import { budgetFailure, deadlinePassed, spentBudget } from "./budget.ts";
import { failTask } from "./task-failure.ts";

export async function expireLease(
  board: BoardMutation,
  taskId: Id<"tasks">,
  epoch: number,
): Promise<void> {
  const { db, now } = board;
  const task = await db.get(taskId);
  const claim = task?.claim;
  if (task === null || task.state !== "claimed" || claim === undefined) return;
  if (claim.epoch !== epoch || claim.until > now) return;
  const event = { task: taskId, agent: claim.agent, epoch, at: now };
  await db.insert("taskEvents", { ...event, type: "lease-expired", data: { until: claim.until } });
  const open = await openAttempt(db, taskId, epoch);
  if (open !== null) {
    await endAttemptRecord(db, {
      ...event,
      attemptId: open,
      outcome: "lost",
      cause: deadlinePassed(task.budget, now) ? "the deadline passed" : "lease expired",
      sessions: [],
    });
  }
  const spent = spentBudget(task.budget, now);
  if (spent !== undefined) {
    await failTask(board, task, budgetFailure(task.kind, spent));
    return;
  }
  await db.patch(taskId, {
    state: "ready",
    claim: undefined,
    budget: { ...task.budget, releasedAt: now },
  });
}
