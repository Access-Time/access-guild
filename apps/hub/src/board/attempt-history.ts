import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";

const ATTEMPT_OUTCOMES = ["completed", "transient", "released", "failed", "lost"] as const;

export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

export type LastAttempt = { attemptId: string; outcome?: AttemptOutcome };

export async function lastAttempt(
  db: DatabaseReader,
  task: Id<"tasks">,
  epoch: number,
): Promise<LastAttempt | null> {
  const event = await db
    .query("taskEvents")
    .withIndex("by_task", (q) => q.eq("task", task))
    .order("desc")
    .filter((q) =>
      q.and(
        q.eq(q.field("epoch"), epoch),
        q.or(q.eq(q.field("type"), "attempt-started"), q.eq(q.field("type"), "attempt-ended")),
      ),
    )
    .first();
  const attemptId: unknown = event?.data?.attemptId;
  if (event === null || typeof attemptId !== "string") return null;
  if (event.type === "attempt-started") return { attemptId };
  const outcome = ATTEMPT_OUTCOMES.find((known) => known === event.data?.outcome) ?? "lost";
  return { attemptId, outcome };
}

export async function openAttempt(
  db: DatabaseReader,
  task: Id<"tasks">,
  epoch: number,
): Promise<string | null> {
  const last = await lastAttempt(db, task, epoch);
  return last === null || last.outcome !== undefined ? null : last.attemptId;
}

export async function endAttemptRecord(
  db: DatabaseWriter,
  ended: {
    task: Id<"tasks">;
    agent: Id<"agents">;
    epoch: number;
    at: number;
    attemptId: string;
    outcome: AttemptOutcome;
    cause?: string;
    sessions: string[];
  },
): Promise<void> {
  const { task, agent, epoch, at, attemptId, outcome, cause, sessions } = ended;
  await db.insert("taskEvents", {
    task,
    type: "attempt-ended",
    agent,
    epoch,
    at,
    data: { attemptId, outcome, ...(cause === undefined ? {} : { cause }), sessions },
  });
}
