import { taskKindOf } from "@access-guild/contracts/agent-roles";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";
import type { AgentIdentity } from "../agents/agent-access.ts";
import { endAttemptRecord, lastAttempt } from "./attempt-history.ts";
import type { BoardMutation } from "./board-mutation.ts";
import { type Claim, holdTask } from "./held-task.ts";

export type ReleaseCause = "transient" | "paused";

type Release = { cause: ReleaseCause; reason: string; now: number };

export async function releaseTask(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number; reason: string; cause: ReleaseCause },
): Promise<void> {
  const task = await holdTask(board, agent, input);
  const release = { cause: input.cause, reason: input.reason, now: board.now };
  await releaseClaim(board.db, task, task.claim, release, {
    cause: input.cause,
    reason: input.reason,
  });
}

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
  const reason = "machine key revoked";
  for (const task of held) {
    if (task.claim === undefined) continue;
    await releaseClaim(db, task, task.claim, { cause: "paused", reason, now }, { cause: reason });
  }
}

async function releaseClaim(
  db: DatabaseWriter,
  task: Doc<"tasks">,
  claim: Claim,
  { cause, reason, now }: Release,
  logged: Record<string, string>,
): Promise<void> {
  const last = await lastAttempt(db, task._id, claim.epoch);
  const event = { task: task._id, agent: claim.agent, epoch: claim.epoch, at: now };
  const paused = cause === "paused";
  if (last !== null && last.outcome === undefined) {
    await endAttemptRecord(db, {
      ...event,
      attemptId: last.attemptId,
      outcome: paused ? "released" : "transient",
      cause: reason,
      sessions: [],
    });
  }
  const uncounted = paused && last !== null && (last.outcome ?? "released") === "released";
  await db.patch(task._id, {
    state: "ready",
    claim: undefined,
    budget: {
      ...task.budget,
      counted: uncounted ? task.budget.counted - 1 : task.budget.counted,
      releasedAt: now,
    },
  });
  await db.insert("taskEvents", { ...event, type: "released", data: logged });
}
