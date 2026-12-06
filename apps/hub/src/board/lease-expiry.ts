import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";
import { endAttemptRecord, openAttempt } from "./attempt-history.ts";
import { budgetFailure, spentBudget } from "./budget.ts";
import { failTask } from "./task-failure.ts";

export async function expireLease(
  db: DatabaseWriter,
  taskId: Id<"tasks">,
  epoch: number,
  now: number,
): Promise<void> {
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
      cause: "lease expired",
      sessions: [],
    });
  }
  const spent = spentBudget(task.budget, now);
  if (spent !== undefined) {
    await failTask(db, task, budgetFailure(task.kind, spent), now);
    return;
  }
  await db.patch(taskId, {
    state: "ready",
    claim: undefined,
    budget: { ...task.budget, releasedAt: now },
  });
}
