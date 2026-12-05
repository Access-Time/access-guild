import type { Board, ClaimedTask } from "@vercel/board";
import type { RunAttempt } from "./attempt.ts";
import type { ModelReadiness } from "./model-check.ts";
import type { TaskRecords } from "./task-records.ts";
import type { Subject, TaskType } from "./task-type.ts";

export type Consideration =
  | { outcome: "completed"; attemptId: string; reconciled?: boolean }
  | { outcome: "failed"; reason: string }
  | { outcome: "blocked"; question: string }
  | { outcome: "denied"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "claim-lost"; attemptId: string; reason: string }
  | { outcome: "released"; reason: string };

export type AsOwner = <T>(write: () => Promise<T>) => Promise<T | null>;
export const REASON_MAX = 1_000;

export const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

export function issues(error: unknown, whole: string): string {
  const list =
    error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)
      ? (error.issues as { path?: unknown; message?: unknown }[])
      : null;
  if (list) {
    return list
      .slice(0, 5)
      .map(
        (issue) =>
          `${(Array.isArray(issue.path) ? issue.path.join(".") : "") || whole}: ${String(issue.message)}`,
      )
      .join("; ");
  }
  return errorText(error);
}

export const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export interface WorkerContext<Request, S extends Subject, Output, Result> {
  board: Board;
  channel: string;
  type: TaskType<Request, S, Output, Result>;
  records: TaskRecords<S>;
  run: RunAttempt<Request, Output>;
  leaseSeconds: number;
  deadlineMs: number;
  maxAttempts: number;
  retryDelayMs: number;
  releasedBackoffMs: number;
  renewIntervalMs: number | undefined;
  unreadable: Map<string, number>;
  log: (line: string) => void;
  modelReady(signal: AbortSignal): Promise<ModelReadiness>;
  halt(failure: string, cause: string, instruction: string): void;
  hold(active: { abort: AbortController; claim: ClaimedTask } | null): void;
}
