import type { TaskKind } from "@access-guild/contracts/agent-roles";
import type { Doc } from "../../convex/_generated/dataModel.js";

export type Budget = Doc<"tasks">["budget"];
export type TaskFailure = NonNullable<Doc<"tasks">["failure"]>;

type Bounds = { name: string; min: number; max: number };

const MINUTE = 60_000;

export const DEADLINE_BOUNDS: Bounds = { name: "deadlineMs", min: MINUTE, max: 120 * MINUTE };
export const LEASE_BOUNDS: Bounds = { name: "leaseMs", min: 30_000, max: 30 * MINUTE };
export const DEFAULT_LEASE_MS = 300_000;

export function checkBounds(value: number, { name, min, max }: Bounds): void {
  if (Number.isInteger(value) && value >= min && value <= max) return;
  throw new Error(`${name} must be ${min} to ${max} ms, not ${value}.`);
}

export function deadlineOf(budget: Budget): number | undefined {
  if (budget.startedAt === undefined || budget.deadlineMs === undefined) return undefined;
  return budget.startedAt + budget.deadlineMs + budget.releasedMs;
}

export function deadlinePassed(budget: Budget, now: number): boolean {
  const deadline = deadlineOf(budget);
  return deadline !== undefined && (budget.releasedAt ?? now) >= deadline;
}

export function attemptLeft(budget: Budget): boolean {
  return budget.counted < budget.maxAttempts;
}

export function spentBudget(budget: Budget, now: number): string | undefined {
  if (deadlinePassed(budget, now)) return "the deadline passed";
  if (!attemptLeft(budget)) return "no attempt left";
  return undefined;
}

export function budgetFailure(kind: TaskKind, spent: string): TaskFailure {
  const reason = `execution budget spent: ${spent}`;
  return kind === "review" ? { reason, marker: "review-incomplete" } : { reason };
}
