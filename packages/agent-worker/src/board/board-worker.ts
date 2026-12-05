import { type Board, BoardError, type ClaimedTask } from "@vercel/board";
import { AttemptStopped, fixThenResume, type RunAttempt } from "./attempt.ts";
import { untrusted } from "./claims.ts";
import { execute } from "./execution-budget.ts";
import { type ModelCheckOptions, modelGate } from "./model-check.ts";
import { taskRecords } from "./task-records.ts";
import type { Subject, TaskType } from "./task-type.ts";
import { type Consideration, errorText, pause, type WorkerContext } from "./worker-context.ts";

const SESSION_EXPIRED = "session_expired";

export interface BoardWorkerOptions<Request, S extends Subject, Output, Result>
  extends ModelCheckOptions {
  board: Board;
  channel: string;
  trustedProducer: string;
  type: TaskType<Request, S, Output, Result>;
  run: RunAttempt<Request, Output>;
  leaseSeconds?: number;
  claimWaitSeconds?: number;
  findWork?: boolean;
  releasedBackoffMs?: number;
  renewIntervalMs?: number;
  deadlineMs?: number;
  transientRetries?: number;
  retryDelayMs?: number;
  boardRefused?: { cause: string; instruction: string };
  onHalt?: (reason: string) => void;
  log?: (line: string) => void;
}

export interface BoardWorker {
  consider(taskId: string): Promise<Consideration>;
  idle(): Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_LEASE_SECONDS = 300;
const DEFAULT_CLAIM_WAIT_SECONDS = 25;
const DEFAULT_RELEASED_BACKOFF_MS = 60_000;
const DEFAULT_DEADLINE_MS = 20 * 60_000;
const DEFAULT_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 10_000;
const CLAIM_RETRY_MS = 5_000;

export function startBoardWorker<Request, S extends Subject, Output, Result>(
  options: BoardWorkerOptions<Request, S, Output, Result>,
): BoardWorker {
  const { board, channel, trustedProducer, type, run: runAttempt } = options;
  const { kind, names } = type;
  const records = taskRecords(type);
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxAttempts = 1 + (options.transientRetries ?? DEFAULT_TRANSIENT_RETRIES);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const claimWaitSeconds = options.claimWaitSeconds ?? DEFAULT_CLAIM_WAIT_SECONDS;
  const releasedBackoffMs = options.releasedBackoffMs ?? DEFAULT_RELEASED_BACKOFF_MS;
  const log = options.log ?? ((line: string) => console.log(`[board-worker] ${line}`));
  const stopping = new AbortController();
  let halted: string | null = null;
  let active: { abort: AbortController; claim: ClaimedTask } | null = null;
  let lastTurn: Promise<unknown> = Promise.resolve();
  let inHand: Promise<unknown> = Promise.resolve();
  const denied = new Set<string>();
  const unreadable = new Map<string, number>();
  const gate = modelGate(options, log);

  function halt(failure: string, cause: string, instruction: string) {
    halted = `${failure} failure: ${cause}`;
    log(`halted: ${halted}. ${instruction} Queued tasks stay ready.`);
    options.onHalt?.(`${halted}. ${instruction}`);
  }

  function serially<T>(work: () => Promise<T>): Promise<T> {
    const next = lastTurn.then(work, work);
    lastTurn = next.catch(() => {});
    return next;
  }

  async function work(taskId: string): Promise<Consideration> {
    if (halted) return { outcome: "skipped", reason: `worker halted: ${halted}` };
    if (stopping.signal.aborted) return { outcome: "skipped", reason: "worker stopping" };
    if ((unreadable.get(taskId) ?? 0) > Date.now()) {
      return { outcome: "skipped", reason: "its history was unreadable; looking again later" };
    }
    const { message: root } = await board.thread(taskId, { limit: 1 });
    const why = untrusted(root, channel, trustedProducer, kind);
    if (why) {
      if (!denied.has(taskId)) log(`task ${taskId} denied: ${why}`);
      denied.add(taskId);
      return { outcome: "denied", reason: why };
    }
    const lapsed =
      root.task?.state === "claimed" && Date.parse(root.task.claim?.until ?? "") <= Date.now();
    if (root.task?.state !== "ready" && !lapsed) {
      return { outcome: "skipped", reason: `task is ${root.task?.state}` };
    }
    let claim: ClaimedTask;
    try {
      claim = await board.tasks.claim(taskId, { lease: leaseSeconds });
    } catch (error) {
      if (error instanceof BoardError && error.status === 409) {
        log(`task ${taskId} not claimed: ${error.code}`);
        return { outcome: "skipped", reason: error.code };
      }
      throw error;
    }
    if (claim.task.text !== root.text) {
      await claim.release().catch(() => {});
      return { outcome: "denied", reason: "task text changed while claiming" };
    }
    return workClaimed(claim);
  }

  async function workClaimed(claim: ClaimedTask): Promise<Consideration> {
    const taskId = claim.task.id;
    const why = untrusted(claim.task, channel, trustedProducer, kind);
    if (why) {
      await claim.release().catch(() => {});
      log(`task ${taskId} released: ${why}`);
      return { outcome: "denied", reason: why };
    }
    let request: Request;
    try {
      request = type.parseRequest(claim.task.text);
    } catch (error) {
      const reason = `${kind} request is invalid: ${error instanceof Error ? error.message.slice(0, 300) : "unreadable"}`;
      await claim.fail(reason).catch(() => {});
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    }
    return execute(worker, claim, request);
  }

  const worker: WorkerContext<Request, S, Output, Result> = {
    board,
    channel,
    type,
    records,
    run: runAttempt,
    leaseSeconds,
    deadlineMs,
    maxAttempts,
    retryDelayMs,
    releasedBackoffMs,
    renewIntervalMs: options.renewIntervalMs,
    unreadable,
    log,
    modelReady: gate.modelReady,
    halt,
    hold: (held) => {
      active = held;
    },
  };

  function holding<T>(work: Promise<T>): Promise<T> {
    inHand = work.catch(() => {});
    return work;
  }

  function consider(taskId: string): Promise<Consideration> {
    return serially(() => holding(work(taskId))).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`task ${taskId} not worked: ${reason}`);
      return { outcome: "skipped", reason } as const;
    });
  }

  async function claimNext(): Promise<Consideration | null> {
    if (stopping.signal.aborted || halted) return null;
    let claim: ClaimedTask | null;
    try {
      claim = await board.tasks.claim(
        {
          channel,
          label: { kind },
          wait: claimWaitSeconds,
          lease: leaseSeconds,
        },
        { signal: stopping.signal },
      );
    } catch (error) {
      if (stopping.signal.aborted) return null;
      if (error instanceof BoardError && error.status === 401 && error.code !== SESSION_EXPIRED) {
        const refused = options.boardRefused ?? {
          cause: `Board rejected the ${names.worker}'s credential (401)`,
          instruction: fixThenResume(`check the ${names.worker}'s Board access`),
        };
        halt("config", refused.cause, refused.instruction);
        return null;
      }
      log(`claim-and-wait failed, asking again shortly: ${errorText(error)}`);
      await pause(CLAIM_RETRY_MS, stopping.signal);
      return null;
    }
    if (!claim) return null;
    if (stopping.signal.aborted) {
      await claim.release().catch(() => {});
      return null;
    }
    const taskId = claim.task.id;
    try {
      return await holding(workClaimed(claim));
    } catch (error) {
      log(`task ${taskId} not worked, asking again shortly: ${errorText(error)}`);
      return { outcome: "skipped", reason: errorText(error) };
    }
  }

  async function findWork(): Promise<void> {
    while (!stopping.signal.aborted && !halted) {
      if (gate.downUntil() > 0) {
        await pause(Math.max(0, gate.downUntil() - Date.now()), stopping.signal);
        if (stopping.signal.aborted) break;
        const check = await gate.modelReady(stopping.signal);
        if (check && "refused" in check) {
          halt(check.refused.kind, check.refused.message, fixThenResume(check.refused.fix));
          break;
        }
        if (check) continue;
      }
      const outcome = await serially(claimNext);
      if (outcome?.outcome === "denied") {
        log(
          `waiting ${releasedBackoffMs / 1000}s before claiming again; while an untrusted task is the oldest ready one, trusted work waits behind it (cancel that task on Board to clear it)`,
        );
        await pause(releasedBackoffMs, stopping.signal);
      } else if (outcome?.outcome === "skipped") {
        await pause(CLAIM_RETRY_MS, stopping.signal);
      }
    }
  }

  const finding = options.findWork === false ? Promise.resolve() : findWork();

  return {
    consider,
    async idle() {
      await inHand;
    },
    async drain() {
      stopping.abort();
      await lastTurn;
      await finding;
    },
    async stop() {
      stopping.abort();
      const held = active;
      if (held) {
        held.abort.abort(new AttemptStopped("stopping", "worker stopping"));
        await held.claim.release().catch(() => {});
      }
      await lastTurn;
      await finding;
    },
  };
}
