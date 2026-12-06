import { AttemptStopped, fixThenResume, type RunAttempt } from "./attempt.ts";
import { type BoardClient, type BoardRefusal, refusalOf } from "./board-client.ts";
import { execute } from "./execution-budget.ts";
import { type ModelCheckOptions, modelGate } from "./model-check.ts";
import type { Subject, TaskType } from "./task-type.ts";
import { type Consideration, errorText, pause, type WorkerContext } from "./worker-context.ts";

export interface BoardWorkerOptions<Request, S extends Subject, Output, Result>
  extends ModelCheckOptions {
  board: BoardClient;
  type: TaskType<Request, S, Output, Result>;
  run: RunAttempt<Request, Output>;
  leaseMs?: number;
  deadlineMs?: number;
  findWork?: boolean;
  renewIntervalMs?: number;
  retryDelayMs?: number;
  completeRetryMs?: number;
  onHalt?: (reason: string) => void;
  log?: (line: string) => void;
}

export interface BoardWorker {
  consider(taskId: string): Promise<Consideration>;
  idle(): Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

const MINUTE = 60_000;
export const LEASE_BOUNDS = { min: 30_000, max: 30 * MINUTE };
export const DEADLINE_BOUNDS = { min: MINUTE, max: 120 * MINUTE };
const DEFAULT_LEASE_MS = 300_000;
const DEFAULT_DEADLINE_MS = 20 * MINUTE;
const DEFAULT_RETRY_DELAY_MS = 10_000;
const DEFAULT_COMPLETE_RETRY_MS = 1_000;

function bounded(name: string, value: number, { min, max }: { min: number; max: number }) {
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  throw new Error(`${name} must be ${min} to ${max} ms (got ${value}).`);
}

interface Offer {
  taskId: string;
  version: number;
}

function claimableTasks(board: BoardClient, onError: (error: unknown) => void) {
  let latest: Offer | null = null;
  let version = 0;
  let tried: Offer | null = null;
  const waiting = new Set<() => void>();
  const unsubscribe = board.watchClaimable((taskId) => {
    version += 1;
    latest = taskId === null ? null : { taskId, version };
    for (const wake of waiting) wake();
  }, onError);
  const fresh = () =>
    latest !== null && !(latest.taskId === tried?.taskId && latest.version === tried.version)
      ? latest
      : null;
  return {
    next(signal: AbortSignal): Promise<Offer | null> {
      return new Promise((resolve) => {
        const check = () => {
          const offer = signal.aborted ? null : fresh();
          if (offer === null && !signal.aborted) return;
          waiting.delete(check);
          signal.removeEventListener("abort", check);
          resolve(offer);
        };
        waiting.add(check);
        signal.addEventListener("abort", check, { once: true });
        check();
      });
    },
    tried(offer: Offer) {
      tried = offer;
    },
    stop: unsubscribe,
  };
}

export function startBoardWorker<Request, S extends Subject, Output, Result>(
  options: BoardWorkerOptions<Request, S, Output, Result>,
): BoardWorker {
  const { board, type } = options;
  const { kind, names } = type;
  const leaseMs = bounded("leaseMs", options.leaseMs ?? DEFAULT_LEASE_MS, LEASE_BOUNDS);
  const deadlineMs = bounded(
    "deadlineMs",
    options.deadlineMs ?? DEFAULT_DEADLINE_MS,
    DEADLINE_BOUNDS,
  );
  const log = options.log ?? ((line: string) => console.log(`[board-worker] ${line}`));
  const stopping = new AbortController();
  const quitting = new AbortController();
  let halted: string | null = null;
  let active: AbortController | null = null;
  let lastTurn: Promise<unknown> = Promise.resolve();
  let inHand: Promise<unknown> = Promise.resolve();
  const gate = modelGate(options, log);

  function halt(failure: string, cause: string, instruction: string) {
    if (halted) return;
    halted = `${failure} failure: ${cause}`;
    log(`halted: ${halted}. ${instruction} Queued tasks stay ready.`);
    quitting.abort();
    options.onHalt?.(`${halted}. ${instruction}`);
  }

  function haltOnRefusal(refusal: BoardRefusal) {
    if (refusal.code === "hub-misconfigured") {
      halt(
        "config",
        `the hub is misconfigured: ${refusal.reason}`,
        fixThenResume("ask the hub operator to fix the setting it names"),
      );
      return;
    }
    halt(
      "config",
      `the hub refused this machine's ${names.worker} machine key (${refusal.code}: ${refusal.reason})`,
      `Store a new machine key with \`pnpm factory machine-key ${names.worker}\`, then run \`pnpm factory resume\`.`,
    );
  }

  const claimable = claimableTasks(board, (error) => {
    const refusal = refusalOf(error, "key-refused", "role-refused", "hub-misconfigured");
    if (refusal) haltOnRefusal(refusal);
    else log(`waiting for work failed: ${errorText(error)}`);
  });

  const worker: WorkerContext<Request, S, Output, Result> = {
    board,
    type,
    run: options.run,
    leaseMs,
    retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    renewIntervalMs: options.renewIntervalMs,
    completeRetryMs: options.completeRetryMs ?? DEFAULT_COMPLETE_RETRY_MS,
    log,
    modelReady: gate.modelReady,
    halt,
    haltOnRefusal,
    hold: (held) => {
      active = held;
    },
  };

  async function claimTask(taskId: string): Promise<Consideration> {
    if (halted) return { outcome: "skipped", reason: `worker halted: ${halted}` };
    if (stopping.signal.aborted) return { outcome: "skipped", reason: "worker stopping" };
    let answer: Awaited<ReturnType<BoardClient["claim"]>>;
    try {
      answer = await board.claim({ taskId, leaseMs, deadlineMs });
    } catch (error) {
      const refusal = refusalOf(error, "key-refused", "role-refused", "hub-misconfigured");
      if (!refusal) throw error;
      haltOnRefusal(refusal);
      return { outcome: "halted", reason: refusal.message };
    }
    if (answer.status !== "claimed") {
      const reason = answer.status === "not-claimable" ? `task is ${answer.state}` : answer.status;
      log(`task ${taskId} not claimed: ${reason}`);
      return { outcome: "skipped", reason };
    }
    const { epoch, until, budget } = answer;
    const held = { taskId, epoch };
    if (stopping.signal.aborted) {
      await board
        .release({ ...held, cause: "paused", reason: "the worker stopped" })
        .catch(() => {});
      return { outcome: "released", reason: "the worker stopped" };
    }
    let request: Request;
    try {
      request = type.parseRequest(answer.request);
    } catch (error) {
      const reason = `${kind} request is invalid: ${errorText(error)}`;
      await board.fail({ ...held, reason }).catch(() => {});
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    }
    const startedAt = budget.startedAt ?? Date.now();
    const deadlineAt = startedAt + (budget.deadlineMs ?? deadlineMs) + budget.releasedMs;
    return execute(worker, { taskId, epoch, until, deadlineAt }, request);
  }

  function serially<T>(work: () => Promise<T>): Promise<T> {
    const next = lastTurn.then(work, work);
    lastTurn = next.catch(() => {});
    return next;
  }

  function consider(taskId: string): Promise<Consideration> {
    return serially(() => {
      const work = claimTask(taskId);
      inHand = work.catch(() => {});
      return work;
    }).catch((error: unknown) => {
      const reason = errorText(error);
      log(`task ${taskId} not worked: ${reason}`);
      return { outcome: "skipped", reason } as const;
    });
  }

  async function findWork(): Promise<void> {
    while (!quitting.signal.aborted) {
      if (gate.downUntil() > 0) {
        await pause(Math.max(0, gate.downUntil() - Date.now()), quitting.signal);
        if (quitting.signal.aborted) break;
        const check = await gate.modelReady(quitting.signal);
        if (check && "refused" in check) {
          halt(check.refused.kind, check.refused.message, fixThenResume(check.refused.fix));
          break;
        }
        if (check) continue;
      }
      const offer = await claimable.next(quitting.signal);
      if (offer === null) break;
      claimable.tried(offer);
      await consider(offer.taskId);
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
      quitting.abort();
      await lastTurn;
      await finding;
      claimable.stop();
    },
    async stop() {
      stopping.abort();
      quitting.abort();
      active?.abort(new AttemptStopped("stopping", "the worker stopped"));
      await lastTurn;
      await finding;
      claimable.stop();
    },
  };
}
