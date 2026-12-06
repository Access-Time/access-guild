import type { Doc } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";
import { taskKindOf } from "../agents/agent-access.ts";

export async function releaseRevokedClaims(
  db: DatabaseWriter,
  agent: Doc<"agents">,
  now: number,
): Promise<void> {
  const held = await db
    .query("tasks")
    .withIndex("by_kind_state", (q) => q.eq("kind", taskKindOf(agent.role)).eq("state", "claimed"))
    .filter((q) => q.eq(q.field("claim.agent"), agent._id))
    .collect();
  for (const task of held) await releaseUncounted(db, task, now, "machine key revoked");
}

async function releaseUncounted(
  db: DatabaseWriter,
  task: Doc<"tasks">,
  now: number,
  cause: string,
): Promise<void> {
  const { claim } = task;
  if (claim === undefined) return;
  const open = await openAttempt(db, task, claim.epoch);
  const event = { task: task._id, agent: claim.agent, epoch: claim.epoch, at: now };
  if (open !== null) {
    await db.insert("taskEvents", {
      ...event,
      type: "attempt-ended",
      data: { attemptId: open, outcome: "released", cause, sessions: [] },
    });
  }
  await db.patch(task._id, {
    state: "ready",
    claim: undefined,
    budget: {
      ...task.budget,
      counted: open === null ? task.budget.counted : task.budget.counted - 1,
      releasedAt: now,
    },
  });
  await db.insert("taskEvents", { ...event, type: "released", data: { cause } });
}

async function openAttempt(
  db: DatabaseWriter,
  task: Doc<"tasks">,
  epoch: number,
): Promise<string | null> {
  const events = await db
    .query("taskEvents")
    .withIndex("by_task", (q) => q.eq("task", task._id))
    .order("desc")
    .filter((q) =>
      q.and(
        q.eq(q.field("epoch"), epoch),
        q.or(q.eq(q.field("type"), "attempt-started"), q.eq(q.field("type"), "attempt-ended")),
      ),
    )
    .first();
  if (events?.type !== "attempt-started") return null;
  const attemptId: unknown = events.data?.attemptId;
  return typeof attemptId === "string" ? attemptId : null;
}
