import { taskKindOf } from "@access-guild/contracts/agent-roles";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader } from "../../convex/_generated/server.js";
import type { AgentIdentity } from "../agents/agent-access.ts";
import { checkTaskRole } from "../agents/agent-access.ts";
import type { BoardMutation } from "./board-mutation.ts";
import {
  type Budget,
  budgetFailure,
  checkBounds,
  DEADLINE_BOUNDS,
  deadlineOf,
  LEASE_BOUNDS,
  spentBudget,
} from "./budget.ts";
import { holdTask, taskById } from "./held-task.ts";
import { choosePreviousReview } from "./previous-review.ts";
import { failTask } from "./task-failure.ts";

export type ClaimAnswer =
  | {
      status: "claimed";
      epoch: number;
      until: number;
      request: Doc<"tasks">["request"];
      budget: Budget;
      attempts: number;
    }
  | { status: "already-claimed" }
  | { status: "not-claimable"; state: Doc<"tasks">["state"] };

export async function nextClaimable(
  db: DatabaseReader,
  agent: AgentIdentity,
): Promise<Id<"tasks"> | null> {
  const task = await db
    .query("tasks")
    .withIndex("by_kind_state", (q) => q.eq("kind", taskKindOf(agent.role)).eq("state", "ready"))
    .first();
  return task?._id ?? null;
}

export async function claimTask(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; leaseMs: number; deadlineMs: number },
): Promise<ClaimAnswer> {
  const { db, now } = board;
  const task = await taskById(db, input.taskId);
  checkTaskRole(agent, task.kind);
  checkBounds(input.deadlineMs, DEADLINE_BOUNDS);
  checkBounds(input.leaseMs, LEASE_BOUNDS);
  if (task.state === "claimed") return { status: "already-claimed" };
  if (task.state !== "ready") return { status: "not-claimable", state: task.state };
  const spent = spentBudget(task.budget, now);
  if (spent !== undefined) {
    await failTask(board, task, budgetFailure(task.kind, spent));
    return { status: "not-claimable", state: "failed" };
  }
  const epoch = task.epoch + 1;
  const budget = claimedBudget(task.budget, input.deadlineMs, now);
  const until = leaseUntil(budget, now, input.leaseMs);
  const previousReview =
    task.kind === "review" && task.budget.startedAt === undefined
      ? await choosePreviousReview(db, task.subjectKey)
      : undefined;
  await db.patch(task._id, {
    state: "claimed",
    claim: { agent: agent.id, until, epoch },
    epoch,
    budget,
    ...(previousReview === undefined ? {} : { previousReview }),
  });
  await db.insert("taskEvents", {
    task: task._id,
    type: "claimed",
    agent: agent.id,
    epoch,
    at: now,
    data: { until },
  });
  await board.scheduleLeaseExpiry(task._id, epoch, until);
  if (task.kind === "review" && epoch === 1) {
    await board.scheduleReviewReaction(task._id, "claimed");
  }
  return {
    status: "claimed",
    epoch,
    until,
    request: task.request,
    budget,
    attempts: task.attempts,
  };
}

export async function renewLease(
  board: BoardMutation,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number; leaseMs: number },
): Promise<{ until: number }> {
  const task = await holdTask(board, agent, input);
  checkBounds(input.leaseMs, LEASE_BOUNDS);
  const until = leaseUntil(task.budget, board.now, input.leaseMs);
  await board.db.patch(task._id, { claim: { ...task.claim, until } });
  await board.scheduleLeaseExpiry(task._id, task.claim.epoch, until);
  return { until };
}

export function leaseUntil(budget: Budget, now: number, leaseMs: number): number {
  const deadline = deadlineOf(budget);
  return deadline === undefined ? now + leaseMs : Math.min(now + leaseMs, deadline);
}

function claimedBudget(budget: Budget, deadlineMs: number, now: number): Budget {
  const { releasedAt, ...kept } = budget;
  return {
    ...kept,
    deadlineMs: budget.deadlineMs ?? deadlineMs,
    startedAt: budget.startedAt ?? now,
    releasedMs: budget.releasedMs + (releasedAt === undefined ? 0 : now - releasedAt),
  };
}
