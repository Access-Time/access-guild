import type { RunAttempt } from "./attempt.ts";
import type { BoardClient, BoardRefusal } from "./board-client.ts";
import type { ModelReadiness } from "./model-check.ts";
import type { StoredResultRef, Subject, TaskType } from "./task-type.ts";

export type Consideration =
  | { outcome: "completed"; attemptId: string; stored: StoredResultRef }
  | { outcome: "failed"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "claim-lost"; attemptId: string | null; reason: string }
  | { outcome: "released"; reason: string }
  | { outcome: "halted"; reason: string };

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

export interface ClaimedTask {
  taskId: string;
  epoch: number;
  until: number;
  deadlineAt: number;
}

export interface WorkerContext<Request, S extends Subject, Output, Result> {
  board: BoardClient;
  type: TaskType<Request, S, Output, Result>;
  run: RunAttempt<Request, Output>;
  leaseMs: number;
  retryDelayMs: number;
  renewIntervalMs: number | undefined;
  completeRetryMs: number;
  log: (line: string) => void;
  modelReady(signal: AbortSignal): Promise<ModelReadiness>;
  halt(failure: string, cause: string, instruction: string): void;
  haltOnRefusal(refusal: BoardRefusal): void;
  hold(active: AbortController | null): void;
}
