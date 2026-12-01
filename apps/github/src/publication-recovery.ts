import { randomUUID } from "node:crypto";
import type { Board, MessageView } from "@vercel/board";
import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import {
  type PublicationOptions,
  type PublicationOutcome,
  publishCompletedReview,
} from "./publication.ts";
import { PUBLICATION_LABEL } from "./publication-record.ts";
import { type RunKind, runKind, scheduledRunRefusal } from "./scheduled-run.ts";

export interface PublicationRecoveryOptions extends PublicationOptions {
  /** The publisher's Board handle: the actor the publication watcher writes as. */
  publisher: () => Board | Promise<Board>;
  /** Whole-run budget, kept below the function's maximum duration. */
  budgetMs?: number;
  /** How long one task's completion is looked for in Board's feed. */
  completionLookupMs?: number;
  /** Completed review tasks read per page of Board's task list (Board answers 500 at most). */
  listPageSize?: number;
  /**
   * The most unsettled tasks one run hands to publication, oldest first. Each handled task
   * settles or counts a delivery attempt, so the next run reaches the ones after it.
   */
  tasksPerRun?: number;
}

/** Kept below the function's 300 s maximum duration. */
const DEFAULT_BUDGET_MS = 240_000;
const DEFAULT_COMPLETION_LOOKUP_MS = 5_000;
/** Time one task's delivery needs at most: its 30 s GitHub deadline plus Board reads and writes. */
const TASK_RESERVE_MS = 40_000;
const DEFAULT_LIST_PAGE_SIZE = 500;
const DEFAULT_TASKS_PER_RUN = 100;
/** Pages of the task list one run reads at most: 100 000 completed review tasks by default. */
const MAX_LIST_PAGES = 200;
/** Board's feed keeps a task's events 30 days; an older completion can no longer be verified. */
const FEED_RETENTION_MS = 29 * 24 * 60 * 60_000;
const RETRY = "the next publication recovery run retries";
const TASK_ID = /^[A-Za-z0-9._:-]{1,200}$/;

type TaskReport = {
  taskId: string;
  outcome: PublicationOutcome | "unverified" | "error";
  reason?: string;
};

/**
 * The bridge's publication recovery route, run every five minutes by Vercel Cron and by the
 * operator after a deploy or a fix, authenticated by `CRON_SECRET` like reconciliation. It finds
 * the bridge's completed review tasks whose delivery never started or did not finish (no
 * `publication` label, or `pending`), and hands each completion to the same publication the
 * watcher runs, as the publisher. Who completed each task is read from Board's own feed, never
 * from the task's labels. Board and GitHub are its only record: there is no queue to lose.
 *
 * `?task=<id>` limits a run to one task; with `&redeliver=1` the operator delivers again a task
 * whose delivery `failed`, once its cause is fixed. Neither reopens the task or reruns review.
 */
export function createPublicationRecoveryHandler(
  options: PublicationRecoveryOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const lookupMs = options.completionLookupMs ?? DEFAULT_COMPLETION_LOOKUP_MS;

  return async (request) => {
    const started = performance.now();
    const runId = randomUUID();
    const run: RunKind = runKind(request);
    const finish = (status: number, outcome: string, details: Record<string, unknown>) => {
      log({ event: "publication-recovery", runId, run, status, outcome, ...details });
      return Response.json({ outcome, runId, run, ...details }, { status });
    };

    if (request.method !== "GET" && request.method !== "POST") {
      return finish(405, "rejected", { reason: "method not allowed" });
    }
    let config: BridgeConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        return finish(500, "failed", { reason: `bridge misconfigured: ${error.message}` });
      }
      throw error;
    }
    const refusal = scheduledRunRefusal(request, config);
    if (refusal) return finish(refusal.status, refusal.outcome, { reason: refusal.reason });
    const params = new URL(request.url).searchParams;
    const only = params.get("task");
    const redeliver = params.get("redeliver") === "1";
    if (only !== null && !TASK_ID.test(only)) {
      return finish(400, "rejected", { reason: "task must be a Board message id" });
    }
    if (redeliver && only === null) {
      return finish(400, "rejected", { reason: "redeliver needs the task it is for" });
    }

    // 1. Completed review tasks of the bridge whose delivery did not settle.
    let board: Board;
    let candidates: { root: MessageView; active: string }[] = [];
    let listed = true;
    try {
      board = await options.publisher();
      const producer = await options.producerActor();
      if (only !== null) {
        const { message, replies } = await board.thread(only, { limit: 1 });
        candidates = [{ root: message, active: (replies.at(-1) ?? message).createdAt }];
      } else {
        // Every completed review task, oldest first, page by page: an unsettled one is reached
        // however many tasks were active after it.
        const pageSize = options.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
        let after: string | undefined;
        listed = false;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const { tasks, cursor } = await board.tasks.list({
            channel: options.channel,
            state: "completed",
            label: { kind: "review" },
            by: producer,
            limit: pageSize,
            ...(after === undefined ? {} : { after }),
          });
          for (const { message, last } of tasks) {
            const status = message.labels[PUBLICATION_LABEL];
            if (status === undefined || status === "pending") {
              candidates.push({ root: message, active: (last ?? message).createdAt });
            }
          }
          if (tasks.length < pageSize || !cursor || cursor === after) {
            listed = true;
            break;
          }
          after = cursor;
        }
      }
    } catch (error) {
      return finish(503, "failed", {
        reason: `Board did not list the review tasks (${error instanceof Error ? error.name : "error"}); ${RETRY}`,
      });
    }

    // 2. Each one's completion, oldest first, handed to publication as the watcher would.
    const tasks: TaskReport[] = [];
    const perRun = options.tasksPerRun ?? DEFAULT_TASKS_PER_RUN;
    let unreached = 0;
    for (const [index, { root, active }] of candidates.entries()) {
      if (
        index >= perRun ||
        budgetMs - (performance.now() - started) < lookupMs + TASK_RESERVE_MS
      ) {
        unreached = candidates.length - index;
        break;
      }
      const report = await recoverTask(root, active);
      tasks.push(report);
      log({ event: "publication-recovery.task", runId, run, ...report });
    }

    const failed = !listed || unreached > 0 || tasks.some((task) => task.outcome === "error");
    return finish(failed ? 503 : 200, failed ? "failed" : "recovered", {
      ...(failed
        ? {
            reason: listed
              ? `some tasks were not recovered; ${RETRY}`
              : `Board listed more completed review tasks than one run reads; ${RETRY}`,
          }
        : {}),
      ...(unreached > 0 ? { unreached } : {}),
      tasks,
    });

    async function recoverTask(root: MessageView, active: string): Promise<TaskReport> {
      const taskId = root.id;
      const task = root.task;
      if (task?.state !== "completed") {
        return { taskId, outcome: "ignored", reason: `task is ${task?.state ?? "not a task"}` };
      }
      try {
        let completedBy: string | null | undefined = await completionActor(
          board,
          options.channel,
          taskId,
          task.epoch,
        );
        if (completedBy === undefined) {
          if (now() - Date.parse(active) < FEED_RETENTION_MS) {
            return {
              taskId,
              outcome: "unverified",
              reason: `Board's feed did not show the task's completion in time; ${RETRY}`,
            };
          }
          // Too old for the feed: publication withholds it, which settles it for later runs.
          completedBy = null;
        }
        const outcome = await publishCompletedReview(
          { taskId, epoch: task.epoch, result: task.result, completedBy },
          { ...options, board },
          { trigger: run, redeliver: redeliver && only === taskId },
        );
        return { taskId, outcome };
      } catch (error) {
        return {
          taskId,
          outcome: "error",
          reason: `delivery did not finish (${error instanceof Error ? error.name : "error"}); ${RETRY}`,
        };
      }
    }

    /** The actor of the task's completion at `epoch`, from Board's feed of its thread. */
    async function completionActor(
      handle: Board,
      channel: string,
      taskId: string,
      epoch: number,
    ): Promise<string | undefined> {
      const signal = AbortSignal.timeout(lookupMs);
      try {
        for await (const event of handle.events(
          { channel, re: taskId, after: taskId },
          { signal },
        )) {
          if (event.type !== "task.completed") continue;
          const payload = event.payload as { epoch?: number; by?: { actor?: unknown } };
          if (payload.epoch === epoch && typeof payload.by?.actor === "string") {
            return payload.by.actor;
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      return undefined;
    }
  };
}
