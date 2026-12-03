import { createHash } from "node:crypto";
import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import {
  type AttemptRun,
  type Budget,
  releasedMs,
  type StoredResult,
  sameValue,
  taskRecords,
} from "./task-records.ts";
import type { Binding, StoredResultRef, Subject, TaskType } from "./task-type.ts";

export type {
  AttemptHistory,
  AttemptOutcome,
  AttemptRun,
  BudgetEnd,
  StoredResult,
} from "./task-records.ts";
export type { Binding, Snapshot, StoredResultRef, Subject, TaskType } from "./task-type.ts";

/** What one attempt gets: a verified request, under a claim the worker holds. */
export interface AttemptInput<Request> {
  request: Request;
  /**
   * The task's thread root. When an earlier attempt held the task with a `needs-input` question,
   * a person's answer is a reply in this thread: the worker passes nothing else for it, and the
   * new execution budget that follows the unblock starts with this attempt.
   */
  taskId: string;
  /** This attempt; tag every Eve session of the attempt with it. */
  attemptId: string;
  /**
   * Aborted when the claim is lost, the deadline passes or the worker stops: stop reasoning,
   * nothing will be accepted.
   */
  signal: AbortSignal;
  /**
   * Records an Eve session as soon as it starts, on the task as well as in evidence, so recovery
   * can find it however the attempt ends.
   */
  recordSession(sessionId: string): void;
  /**
   * Present when this attempt was interrupted and continues under a new valid claim of the same
   * task and snapshot: the Eve sessions it recorded. Reattach to them rather than reason again,
   * or throw {@link SessionUnavailable} so a fresh attempt starts with fresh context.
   */
  resume?: { sessions: string[] };
}

/**
 * The attempt seam: an agent's reasoning over one task's request. It never touches Board; the
 * lifecycle around it claims, renews, bounds, validates, stores and completes. Anything it throws
 * is a transient failure that a fresh attempt may retry, except an {@link AttemptError}.
 */
export type RunAttempt<Request, Output> = (input: AttemptInput<Request>) => Promise<Output>;

export type AttemptErrorKind = "auth" | "config" | "access-refused" | "needs-input";

/**
 * An attempt outcome no retry can fix. `auth`/`config`: the worker itself cannot work (a
 * credential, a setting): the task fails and the worker stops claiming until the operator applies
 * `fix` and restarts it (the message says which credential or setting, never its value).
 * `access-refused`: this task's own input was refused: the task fails with the reason and other
 * work goes on. `needs-input`: a person must answer the message's question before the work can
 * go on.
 */
export class AttemptError extends Error {
  readonly kind: AttemptErrorKind;
  /** For `auth`/`config`: what the operator runs to fix it. */
  readonly fix: string;

  constructor(kind: AttemptErrorKind, message: string, fix = "`pnpm factory bootstrap`") {
    super(message);
    this.name = "AttemptError";
    this.kind = kind;
    this.fix = fix;
  }
}

/**
 * An interrupted attempt's sessions cannot be continued (gone, ended, stranded by an Eve upgrade
 * or settled without a reply). Recovery records it and starts a fresh attempt with fresh context.
 */
export class SessionUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionUnavailable";
  }
}

/**
 * A model call failed after Eve's own retries (Eve's `MODEL_CALL_FAILED`): the model endpoint may
 * be unable to serve the model now (a provider out of usage or down), or the task's request may be
 * one the model refuses. The worker tells the two apart with a model check.
 */
export class ModelCallFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCallFailed";
  }
}

/** Why the worker stopped an attempt: enforced by code, whatever the model is doing. */
export class AttemptStopped extends Error {
  readonly why: "claim-lost" | "deadline" | "stopping";

  constructor(why: "claim-lost" | "deadline" | "stopping", message: string) {
    super(message);
    this.name = "AttemptStopped";
    this.why = why;
  }
}

/** A model check the operator must fix: no check can pass until they act. */
export interface CheckRefusal {
  kind: "auth" | "config";
  message: string;
  /** What the operator runs to fix it. */
  fix: string;
}

export interface BoardWorkerOptions<Request, S extends Subject, Output, Result> {
  /** The worker's Board handle, acting as its profile. */
  board: Board;
  /** The worker's channel; tasks anywhere else are never worked. */
  channel: string;
  /**
   * The only producer whose tasks are accepted, matching who made a task: an actor
   * (`<principal>+<profile>`), never a principal alone.
   */
  trustedProducer: string;
  /** What the worker's tasks look like on Board and what its attempts produce. */
  type: TaskType<Request, S, Output, Result>;
  /** Runs one attempt. */
  run: RunAttempt<Request, Output>;
  /** Lease asked for, in seconds; Board grants up to its cap (five minutes on Vercel's board). */
  leaseSeconds?: number;
  /** How long one claim-and-wait holds for a ready task before the worker asks again; 25 s by default. */
  claimWaitSeconds?: number;
  /**
   * False: the worker never looks for work and only works tasks given to `consider`. True by
   * default: while idle it asks claim-and-wait for the next trusted task.
   */
  findWork?: boolean;
  /**
   * After the trust re-check releases a claimed task, the worker waits this long before it asks
   * claim-and-wait again, so a task that Board keeps answering first is not claimed and released
   * in a tight loop. Trusted work behind it waits while it is the oldest ready task. A transient
   * failure is not a release: the worker asks again after a short outage pause instead.
   */
  releasedBackoffMs?: number;
  /** Renewal period; by default a third of the lease Board actually granted. */
  renewIntervalMs?: number;
  /**
   * A task's execution budget across all its attempts, from the first one's start; time the task
   * waited released because the model endpoint could not serve the model does not count.
   */
  deadlineMs?: number;
  /** Fresh attempts after the first, within the same budget. */
  transientRetries?: number;
  /** Pause before a retry, inside the budget. */
  retryDelayMs?: number;
  /**
   * Sends the model one tiny request; throws when the model endpoint cannot serve the model. Run
   * after a claim, before the first attempt, and after a failed model call. When it fails, the
   * task is released for any worker and no attempt counts. A failure `checkRefusal` answers means
   * no check can pass until the operator acts: the worker halts as for an `auth`/`config` failure.
   * Without it, the worker never checks.
   */
  modelCheck?: (signal: AbortSignal) => Promise<void>;
  /** The refusal a failed model check is, or null when it is unavailability. */
  checkRefusal?: (error: unknown) => CheckRefusal | null;
  /**
   * After a failed model check, the worker claims nothing for this long, then checks again before
   * it claims; the pause doubles after each failed check up to `max`. 1 and 5 minutes by default.
   */
  modelPauseMs?: { min: number; max: number };
  /**
   * What the worker logs when Board refuses its credential (401) on claim-and-wait: the cause and
   * the operator's fix. The worker halts.
   */
  boardRefused?: { cause: string; fix: string };
  log?: (line: string) => void;
}

export type Consideration =
  /** `reconciled`: recovery accepted a result an earlier claim stored, without working again. */
  | { outcome: "completed"; attemptId: string; reconciled?: boolean }
  | { outcome: "failed"; reason: string }
  | { outcome: "blocked"; question: string }
  | { outcome: "denied"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "claim-lost"; attemptId: string; reason: string }
  /** The model endpoint could not serve the model: the task went back to ready for any worker. */
  | { outcome: "released"; reason: string };

export interface BoardWorker {
  /** Works one task referenced directly, after verifying it like claimed work. */
  consider(taskId: string): Promise<Consideration>;
  /** Resolves once the task in hand, if any, is finished with; a wait for work does not count. */
  idle(): Promise<void>;
  /** Stops looking for work; a held claim is released for another worker. */
  stop(): Promise<void>;
}

const DEFAULT_LEASE_SECONDS = 300;
const DEFAULT_CLAIM_WAIT_SECONDS = 25;
const DEFAULT_RELEASED_BACKOFF_MS = 60_000;
const DEFAULT_DEADLINE_MS = 20 * 60_000;
const DEFAULT_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 10_000;
const DEFAULT_MODEL_PAUSE_MS = { min: 60_000, max: 5 * 60_000 };
/** Pause after claim-and-wait itself failed (Board or the network), before asking again. */
const CLAIM_RETRY_MS = 5_000;
/** Tries at the record ending a settled task's budget. */
const SETTLED_WRITES = 3;

/** A Board write as a claim's owner: a lost claim aborts the attempt and answers null. */
type AsOwner = <T>(write: () => Promise<T>) => Promise<T | null>;
/** Board keeps a task's failure, cancel or hold reason up to 1,000 characters. */
const REASON_MAX = 1_000;

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** A contract rejection (a Zod error's issues) as its reasons, without echoing the rejected values. */
function issues(error: unknown, whole: string): string {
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

const stopOf = (signal: AbortSignal) =>
  signal.reason instanceof AttemptStopped
    ? signal.reason
    : new AttemptStopped("stopping", errorText(signal.reason));

/** Why a task is not this worker's to work, or null when it is. */
function untrusted(
  task: MessageView,
  channel: string,
  trustedProducer: string,
  kind: string,
): string | null {
  if (!task.task) return "not a task";
  if (task.channel !== channel) return `channel ${task.channel} is not the ${kind} channel`;
  if (task.task.by !== trustedProducer) {
    return `producer ${task.task.by} is not the trusted producer`;
  }
  if (task.from !== null) return "root was imported by sync, not written on Board";
  if (task.re !== null) return "not a thread root";
  if (task.labels.kind !== kind) return `not labelled kind=${kind}`;
  return null;
}

/** Waits `ms`, or less when `signal` aborts first. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * An agent's deterministic Board lifecycle for one task type: while idle it asks Board's
 * claim-and-wait for the oldest ready task of the trusted producer (asking again at once when none
 * came), re-checks the claimed task's trust and releases it when that fails, works one task at a
 * time under a renewed lease, runs an attempt only after the claim, then accepts a validated
 * result on the task and completes it. Execution is bounded: one execution budget per task across
 * its attempts, a fixed number of transient retries, and immediate stops for auth/config failures
 * and questions for a person. A lost claim aborts the attempt and nothing is accepted. Idle
 * waiting makes no model calls.
 */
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
  /** Set when an auth/config failure means no further work can succeed until the operator acts. */
  let halted: string | null = null;
  /** Aborts the active attempt on shutdown. */
  let active: { abort: AbortController; claim: ClaimedTask } | null = null;
  /**
   * The consideration in progress, which the next one waits for: in-process ordering only, never
   * a queue of work. Ready tasks on Board stay the only record of what is left to do.
   */
  let lastTurn: Promise<unknown> = Promise.resolve();
  /** The task in hand being worked, if any: never a wait for work. */
  let inHand: Promise<unknown> = Promise.resolve();
  const denied = new Set<string>();
  /** Tasks whose history Board could not answer, until when they are left alone. */
  const unreadable = new Map<string, number>();
  const modelPauseMs = options.modelPauseMs ?? DEFAULT_MODEL_PAUSE_MS;
  /** Set after a failed model check: no claim before this time, and a check before the next. */
  let modelDownUntil = 0;
  let modelPause = modelPauseMs.min;

  /**
   * Checks the model can serve an attempt now: null when it can (or nothing checks it, or the
   * check was stopped), else why not. An unavailable model pauses claiming, longer after each
   * failed check; a refused check is the operator's to fix and pauses nothing (the caller halts).
   */
  async function modelReady(
    signal: AbortSignal,
  ): Promise<null | { unavailable: string } | { refused: CheckRefusal }> {
    if (!options.modelCheck) return null;
    try {
      await options.modelCheck(signal);
    } catch (error) {
      if (signal.aborted) return null;
      // The endpoint's own answer, redacted by the check, stays in this local log.
      const detail =
        error && typeof error === "object" && "detail" in error && error.detail
          ? ` (endpoint said: ${String(error.detail).slice(0, 300)})`
          : "";
      const refused = options.checkRefusal?.(error);
      if (refused) {
        log(`model check refused (${refused.kind}): ${refused.message}${detail}`);
        return { refused };
      }
      const reason = errorText(error);
      modelDownUntil = Date.now() + modelPause;
      log(
        `model check failed: ${reason}${detail}; claiming nothing for ${modelPause / 1000}s, then checking again`,
      );
      modelPause = Math.min(modelPause * 2, modelPauseMs.max);
      return { unavailable: reason };
    }
    if (modelDownUntil > 0) log("model check passed; claiming work again");
    modelDownUntil = 0;
    modelPause = modelPauseMs.min;
    return null;
  }

  /** Stops claiming until the operator fixes `kind` and restarts the worker. */
  function halt(failure: string, cause: string, fix: string) {
    halted = `${failure} failure: ${cause}`;
    log(
      `halted: ${halted}. Fix it (${fix}) and restart the ${names.worker} (\`pnpm factory up\`); queued tasks stay ready.`,
    );
  }

  /** One task at a time: every consideration waits for the one before it. */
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
    // A claim whose lease ran out is over: the task is claimable although its label says claimed.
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
    // The claim answers the task as it is now: verify again what was verified before claiming.
    if (claim.task.text !== root.text) {
      await claim.release().catch(() => {});
      return { outcome: "denied", reason: "task text changed while claiming" };
    }
    return workClaimed(claim);
  }

  /**
   * Works a task this worker just claimed. The trust check runs again on the task as the claim
   * answered it, whoever chose the task: one that fails it is released and logged, never worked.
   */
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
    return execute(claim, request);
  }

  /**
   * Keeps the claim while the task is worked: renews a third of the way through each granted lease
   * (never assuming more than Board granted) and enforces the deadline. A lost claim, a lease that
   * ran out because renewals kept failing, or the deadline aborts the returned signal.
   */
  function keepClaim(claim: ClaimedTask, deadlineAt: number) {
    const abort = new AbortController();
    let until = Date.parse(claim.until);
    const renewEvery = () =>
      options.renewIntervalMs ?? Math.max(Math.max(until - Date.now(), 0) / 3, 1_000);
    let renewAt = Date.now() + renewEvery();
    let timer: NodeJS.Timeout | undefined;
    const end = (stop: AttemptStopped) => {
      if (abort.signal.aborted) return;
      log(`task ${claim.task.id} ${stop.message}; stopping the attempt`);
      abort.abort(stop);
    };
    const tick = async () => {
      if (abort.signal.aborted) return;
      if (Date.now() >= deadlineAt) {
        return end(new AttemptStopped("deadline", `${kind} deadline passed`));
      }
      if (Date.now() >= renewAt) {
        try {
          // Board answers the lease it granted, which may be shorter than asked.
          until = Date.parse((await claim.renew(leaseSeconds)).until);
          log(
            `task ${claim.task.id} lease renewed while working (until ${new Date(until).toISOString()})`,
          );
        } catch (error) {
          if (error instanceof BoardError && error.code === "claim_lost") {
            return end(new AttemptStopped("claim-lost", `claim lost: ${error.message}`));
          }
          if (Date.now() >= until) {
            return end(
              new AttemptStopped("claim-lost", "claim lost: lease expired while renewal failed"),
            );
          }
          log(`task ${claim.task.id} renewal failed, retrying: ${errorText(error)}`);
        }
        renewAt = Date.now() + renewEvery();
      }
      schedule();
    };
    const schedule = () => {
      if (abort.signal.aborted) return;
      const next = Math.min(renewAt, deadlineAt) - Date.now();
      timer = setTimeout(tick, Math.max(next, 0));
    };
    schedule();
    return { abort, stop: () => clearTimeout(timer) };
  }

  /** Works the task under the claim: attempts within its budget, then one settlement. */
  async function execute(claim: ClaimedTask, request: Request): Promise<Consideration> {
    const taskId = claim.task.id;
    const actor = claim.task.task?.claim?.actor ?? "";
    const subject = type.subject(taskId, request);
    const snapshot = type.snapshot(subject);
    log(`task ${taskId} claimed (epoch ${claim.epoch}, lease until ${claim.until})`);
    // Elapsed time and retries carry over from earlier attempts on Board, by any process.
    let history: Awaited<ReturnType<typeof records.readAttemptHistory>>;
    try {
      history = await records.readAttemptHistory(board, channel, taskId, actor);
    } catch (error) {
      // Nothing is decided on a history Board could not answer: the task waits for a later look.
      unreadable.set(taskId, Date.now() + releasedBackoffMs);
      await claim.release().catch(() => {});
      throw error;
    }
    if (history.attempts.length === 0 && history.previousBudget) {
      log(
        `task ${taskId} new execution budget: the previous one ended with ${history.previousBudget.endedBy}`,
      );
    }
    const claimedAt = Date.now();
    const budgetStartedAt = history.startedAt ?? claimedAt;
    // Time the task waited released because the model endpoint could not serve the model spends
    // none of the budget: the deadline moves on by that much.
    const deadlineAt =
      budgetStartedAt + deadlineMs + releasedMs(history.released, budgetStartedAt, claimedAt);
    const budget: Budget = {
      budgetStartedAt: new Date(budgetStartedAt).toISOString(),
      deadlineAt: new Date(deadlineAt).toISOString(),
      maxAttempts,
    };
    const attempts = history.attempts;
    /** Attempts that count against the retries: a released one never reached the model. */
    const counted = () => attempts.filter((run) => run.outcome !== "model-unavailable").length;
    const kept = keepClaim(claim, deadlineAt);
    const { signal } = kept.abort;
    active = { abort: kept.abort, claim };

    const lost = (attemptId: string): Consideration => {
      const reason = errorText(signal.reason);
      log(`task ${taskId} ${attemptId} stopped (${reason}); nothing accepted`);
      return { outcome: "claim-lost", attemptId, reason };
    };
    /** A Board write as the claim's owner; a lost claim aborts the attempt and answers null. */
    const asOwner = async <T>(write: () => Promise<T>): Promise<T | null> => {
      try {
        return await write();
      } catch (error) {
        if (!(error instanceof BoardError && error.code === "claim_lost")) throw error;
        kept.abort.abort(new AttemptStopped("claim-lost", `claim lost: ${error.message}`));
        return null;
      }
    };
    /**
     * Gives the task back to ready, for any worker whose model can serve it. Once the budget has
     * started, a record says when, so the time until the task is worked again does not spend it.
     */
    const release = async (reason: string): Promise<Consideration> => {
      if (counted() > 0) {
        try {
          if (await stillOwner(claim, asOwner)) {
            await board.reply(taskId, {
              text: records.releasedRecord(reason, new Date().toISOString()),
              noSync: true,
            });
          }
        } catch (error) {
          log(`task ${taskId} release not recorded: ${errorText(error)}`);
        }
      }
      await claim.release().catch(() => {});
      log(`task ${taskId} released, for any ${names.worker} to take: ${reason}`);
      return { outcome: "released", reason };
    };
    /** Settles an unfinished task as failed, with INCOMPLETE evidence on the task. */
    const exhaust = async (cause: string, reason: string): Promise<Consideration> => {
      const at = attempts.at(-1)?.attemptId ?? `${kind}-${taskId}`;
      // Establish ownership before writing evidence: a stale owner leaves nothing behind.
      if (!(await stillOwner(claim, asOwner))) return lost(at);
      const evidence = records.incompleteEvidence(
        subject,
        reason,
        cause,
        budget,
        attempts,
        await feedEnd(),
      );
      await board.reply(taskId, { text: evidence, noSync: true });
      if (!(await asOwner(() => claim.fail(reason.slice(0, REASON_MAX))))) return lost(at);
      // Only now is the budget over: a refused fail leaves the evidence but not the reset.
      await recordSettled(taskId, records.settledRecord("failed", at, claim));
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    };
    /**
     * Records how an attempt ended, as the claim's owner: a stale owner must not end an attempt
     * a new owner would resume. False when the claim is lost.
     */
    const endAttempt = async (run: AttemptRun, next: string): Promise<boolean> => {
      if (!(await stillOwner(claim, asOwner))) return false;
      await board.reply(taskId, { text: records.attemptEnd(run, next), noSync: true });
      log(`task ${taskId} ${run.attemptId} ended: ${run.cause}`);
      return true;
    };
    /** Ends an attempt the deadline stopped; the loop then settles the task as INCOMPLETE. */
    const deadlinePassed = (run: AttemptRun, cause: string) => {
      run.outcome = "deadline";
      run.cause = cause;
      return endAttempt(run, "No retry left.");
    };

    try {
      // A result an earlier claim stored but never completed with: accept it if it is that
      // claim's valid result for this snapshot, rather than work again.
      for (const stored of [...history.results].reverse()) {
        const checked = await storedResultProblem(stored, attempts, subject);
        if ("problem" in checked) {
          await board.reply(taskId, {
            text: records.rejectedResultRecord(stored, checked.problem),
            noSync: true,
          });
          log(
            `task ${taskId} stored ${names.result} ${stored.message} not accepted: ${checked.problem}`,
          );
          continue;
        }
        // Establish ownership before accepting: a stale owner accepts nothing.
        if (!(await stillOwner(claim, asOwner))) return lost(stored.attemptId);
        await board.reply(taskId, { text: records.reconciledRecord(stored, claim), noSync: true });
        const { message, attachment, sha256 } = stored;
        const done = await complete(
          claim,
          checked.result,
          { message, attachment, sha256 },
          asOwner,
        );
        if (!done) return lost(stored.attemptId);
        log(
          `task ${taskId} reconciled: accepted ${names.result} ${stored.message} of ${stored.attemptId}`,
        );
        return { outcome: "completed", attemptId: stored.attemptId, reconciled: true };
      }

      // No attempt starts on a model the endpoint cannot serve: the task goes back to ready. A
      // refused check is this worker's own setup, not the task's: released too, and the worker halts.
      const check = await modelReady(signal);
      if (check && "refused" in check) {
        const { refused } = check;
        const released = await release(`${refused.kind}: ${refused.message}`);
        halt(refused.kind, refused.message, refused.fix);
        return released;
      }
      if (check) return release(`the model endpoint cannot serve the model: ${check.unavailable}`);

      // An attempt cut short (crash, restart, lost lease) of this same snapshot, with recorded
      // sessions, is continued rather than started over. Anything else gets a fresh attempt.
      const last = attempts.at(-1);
      let resumable =
        last?.outcome === "interrupted" &&
        last.sessions.length > 0 &&
        snapshot !== null &&
        sameValue(last.snapshot, snapshot)
          ? last
          : null;

      for (;;) {
        const previous = attempts.at(-1);
        if (signal.aborted && stopOf(signal).why !== "deadline") {
          return lost(previous?.attemptId ?? `${kind}-${taskId}`);
        }
        if (signal.aborted || Date.now() >= deadlineAt) {
          return exhaust(
            "deadline",
            `${kind} deadline of ${deadlineMs / 60_000} minutes passed after ${counted()} attempt(s); ${kind} INCOMPLETE`,
          );
        }
        const resumed = resumable;
        resumable = null;
        if (!resumed && counted() >= maxAttempts) {
          return exhaust(
            "retries",
            `${counted()} attempts did not finish (${maxAttempts - 1} transient retries allowed); last: ${previous?.cause ?? previous?.outcome}; ${kind} INCOMPLETE`,
          );
        }
        const run: AttemptRun = resumed ?? {
          attemptId: `${kind}-${taskId}-e${claim.epoch}-a${attempts.length + 1}`,
          // A released attempt was no retry: its successor takes its number.
          attempt: counted() + 1,
          startedAt: new Date().toISOString(),
          outcome: "interrupted",
          cause: null,
          sessions: [],
          snapshot,
        };
        const binding = { ...subject, attemptId: run.attemptId } as Binding<S>;
        if (resumed) {
          await board.reply(taskId, {
            text: records.resumeRecord(binding, run, claim),
            noSync: true,
          });
          log(
            `task ${taskId} ${run.attemptId} resumed (attempt ${run.attempt} of up to ${maxAttempts}, sessions ${run.sessions.join(", ")})`,
          );
        } else {
          attempts.push(run);
          await board.reply(taskId, {
            text: records.attemptRecord(binding, run, budget, claim, history.previousBudget),
            noSync: true,
          });
          log(
            `task ${taskId} ${run.attemptId} started (attempt ${run.attempt} of up to ${maxAttempts})`,
          );
        }

        let output: Output | null = null;
        // Session records land on the task in order, before anything else of the attempt.
        let sessionWrites = Promise.resolve();
        const recordSession = (sessionId: string) => {
          if (run.sessions.includes(sessionId)) return;
          run.sessions.push(sessionId);
          sessionWrites = sessionWrites
            .then(() =>
              board.reply(taskId, {
                text: records.sessionRecord(run.attemptId, sessionId),
                noSync: true,
              }),
            )
            .then(
              () => {},
              (error: unknown) =>
                log(`task ${taskId} session ${sessionId} not recorded: ${errorText(error)}`),
            );
        };
        try {
          output = await runAttempt({
            request,
            taskId,
            attemptId: run.attemptId,
            signal,
            recordSession,
            ...(resumed ? { resume: { sessions: [...run.sessions] } } : {}),
          });
        } catch (error) {
          if (!signal.aborted && error instanceof SessionUnavailable) {
            run.outcome = "unresumable";
            run.cause = `could not resume: ${errorText(error)}`;
          } else if (!signal.aborted) {
            if (error instanceof AttemptError && error.kind === "needs-input") {
              run.outcome = "needs-input";
              run.cause = error.message.slice(0, 500);
              return block(claim, binding, run, attempts, asOwner, lost);
            }
            // A failed model call with a model that fails its check too: the endpoint, not this
            // task. With a model that passes, the task's own request failed: a normal retry. A
            // refused check (the client key, the model setting) is the operator's, as auth/config.
            const check = error instanceof ModelCallFailed ? await modelReady(signal) : null;
            const failure =
              error instanceof AttemptError
                ? error
                : check && "refused" in check
                  ? check.refused
                  : null;
            if (failure) {
              run.outcome = failure.kind;
              run.cause = failure.message.slice(0, 300);
              const settled = await exhaust(failure.kind, `${failure.kind}: ${run.cause}`);
              // A refused input is this task's problem; anything else stops the worker.
              if (settled.outcome === "failed" && failure.kind !== "access-refused") {
                halt(failure.kind, run.cause, failure.fix);
              }
              return settled;
            }
            if (check && "unavailable" in check) {
              run.outcome = "model-unavailable";
              run.cause = `the model endpoint cannot serve the model: ${check.unavailable}`;
            } else {
              run.outcome = "transient";
              run.cause = `${kind} analysis could not finish: ${errorText(error)}`;
            }
          }
        }
        await sessionWrites;
        if (signal.aborted) {
          if (stopOf(signal).why !== "deadline") return lost(run.attemptId);
          if (!(await deadlinePassed(run, `${kind} deadline passed during the attempt`))) {
            return lost(run.attemptId);
          }
          continue;
        }

        if (run.outcome === "model-unavailable") {
          const next = `Released: any ${names.worker} may take the task. This attempt does not count against the retries.`;
          if (!(await endAttempt(run, next))) return lost(run.attemptId);
          return release(run.cause ?? "the model endpoint cannot serve the model");
        }

        let result: Result | null = null;
        if (output) {
          try {
            result = type.bind(output, binding);
          } catch (error) {
            run.outcome = "transient";
            run.cause = `${kind} analysis produced an invalid ${names.result}: ${issues(error, names.result)}`;
          }
        }
        if (result === null) {
          const retrying = counted() < maxAttempts && Date.now() < deadlineAt;
          const next = retrying ? "Retrying in a fresh attempt." : "No retry left.";
          if (!(await endAttempt(run, next))) return lost(run.attemptId);
          // Nothing failed transiently when only resuming did: the fresh attempt starts at once.
          if (retrying && retryDelayMs > 0 && run.outcome !== "unresumable") {
            await pause(retryDelayMs, signal);
          }
          continue;
        }

        const accepted = await accept(claim, result, run.attemptId, signal, asOwner);
        if (!accepted) {
          // Only the deadline settles the task; a lost claim or shutdown leaves it to its owner.
          if (stopOf(signal).why !== "deadline") return lost(run.attemptId);
          if (
            !(await deadlinePassed(
              run,
              `${kind} deadline passed while accepting the ${names.result}`,
            ))
          ) {
            return lost(run.attemptId);
          }
          continue;
        }
        run.outcome = "completed";
        return { outcome: "completed", attemptId: run.attemptId };
      }
    } finally {
      kept.stop();
      active = null;
    }
  }

  /**
   * Stores the result on the task and completes it naming that result, as the claim's owner.
   * Nothing is stored once the attempt stopped, and a stored result counts for recovery only once
   * the claim proved it still held the task after the result landed.
   */
  async function accept(
    claim: ClaimedTask,
    result: Result,
    attemptId: string,
    signal: AbortSignal,
    asOwner: AsOwner,
  ): Promise<boolean> {
    const taskId = claim.task.id;
    // Establish ownership again right before storing output: a stale owner stores nothing.
    const owned = await stillOwner(claim, asOwner);
    if (!owned || signal.aborted) return false;
    log(`task ${taskId} lease renewed before storing the ${names.result} (until ${owned.until})`);
    const bytes = new TextEncoder().encode(`${JSON.stringify(result, null, 2)}\n`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = await board.upload({
      data: bytes,
      name: `${kind}-${names.result}.json`,
      type: "application/json",
    });
    if (signal.aborted) return false;
    const reply = await board.reply(taskId, {
      text: `${type.summary(result)}\n\n${records.storedResultRecord(attemptId, sha256, { epoch: claim.epoch, until: owned.until })}`,
      attachments: [file],
      noSync: true,
    });
    // The claim may have ended while the reply was on its way: only a renewal after it proves not.
    const held = signal.aborted ? null : await stillOwner(claim, asOwner);
    if (!held || signal.aborted) return false;
    await board.reply(taskId, {
      text: records.confirmedResultRecord(attemptId, reply.id, {
        epoch: claim.epoch,
        until: held.until,
      }),
      noSync: true,
    });
    // Completion under the claim accepts exactly this result; without it the reply is inert.
    return complete(claim, result, { message: reply.id, attachment: file.id, sha256 }, asOwner);
  }

  /** Completes the task naming one stored result, which accepts it: the claim must still hold. */
  async function complete(
    claim: ClaimedTask,
    result: Result,
    stored: StoredResultRef,
    asOwner: AsOwner,
  ): Promise<boolean> {
    const completed = await asOwner(() => claim.complete(type.completion(result, stored)));
    if (!completed) return false;
    log(
      `task ${claim.task.id} completed with ${names.result} ${stored.message} (${type.outcome(result)})`,
    );
    return true;
  }

  /**
   * Checks a result an earlier claim stored without completing the task. It answers the result
   * only when it is a complete, contract-valid result for exactly this task and snapshot, by an
   * attempt recorded in the current budget, stored while its owner's lease still ran and confirmed
   * by that claim renewing after it landed (a claim ends for good, by expiry, release, hold, cancel
   * or another owner, so such a result cannot come from a stale owner), and unchanged since.
   * Otherwise it answers why the result must never be accepted.
   */
  async function storedResultProblem(
    stored: StoredResult,
    attempts: AttemptRun[],
    subject: S,
  ): Promise<{ problem: string } | { result: Result }> {
    const run = attempts.find((attempt) => attempt.attemptId === stored.attemptId);
    if (!run) return { problem: "its attempt is not recorded in this task's execution budget" };
    const snapshot = type.snapshot(subject);
    if (!snapshot || !sameValue(run.snapshot, snapshot)) {
      return { problem: `its attempt ${names.worked} another ${names.snapshot}` };
    }
    if (!(Date.parse(stored.storedAt) < Date.parse(stored.leaseUntil))) {
      return { problem: "it was stored after its claim's lease ended, by a stale owner" };
    }
    if (!stored.confirmed) {
      return {
        problem:
          "its claim never confirmed holding the task after storing it, so it may have been stored by a stale owner after the claim was released, held, canceled or taken over",
      };
    }
    const bytes = new Uint8Array(await (await board.download(stored.attachment)).arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== stored.sha256) {
      return { problem: "its attachment does not match the digest recorded when it was stored" };
    }
    let result: Result;
    try {
      result = type.parseResult(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (error) {
      return { problem: `the ${names.result} contract rejects it: ${issues(error, names.result)}` };
    }
    if (!sameValue(type.bindingOf(result), { ...subject, attemptId: stored.attemptId })) {
      return { problem: `it is bound to another task, attempt or ${names.snapshot}` };
    }
    return { result };
  }

  /**
   * Holds the task for a person with the question and the attempts' evidence; nothing is guessed.
   * The attempt is ended first, so it is never resumed as interrupted, whatever follows.
   */
  async function block(
    claim: ClaimedTask,
    binding: Binding<S>,
    run: AttemptRun,
    attempts: AttemptRun[],
    asOwner: AsOwner,
    lost: (attemptId: string) => Consideration,
  ): Promise<Consideration> {
    const taskId = claim.task.id;
    const question = run.cause ?? "";
    if (!(await stillOwner(claim, asOwner))) return lost(binding.attemptId);
    await board.reply(taskId, {
      text: records.attemptEnd(run, "Held for a person."),
      noSync: true,
    });
    const evidence = records.blockedEvidence(binding, question, attempts, await feedEnd());
    await board.reply(taskId, { text: evidence, noSync: true });
    const held = await asOwner(() =>
      claim.block(question.slice(0, REASON_MAX), { kind: "needs_input" }),
    );
    if (!held) return lost(binding.attemptId);
    // Only now is the budget over: a refused hold leaves the evidence but not the reset.
    await recordSettled(taskId, records.settledRecord("blocked", binding.attemptId, claim));
    log(`task ${taskId} blocked for a person: ${question}`);
    return { outcome: "blocked", question };
  }

  /** Renews `claim` as its owner right before a write that only the owner may make. */
  function stillOwner(claim: ClaimedTask, asOwner: AsOwner) {
    return asOwner(() => claim.renew(leaseSeconds));
  }

  /**
   * The channel's event feed position now: evidence records it so recovery can read from there
   * whether a person later reopened or unblocked the task.
   */
  async function feedEnd(): Promise<string> {
    return (await board.poll({ channel, last: 1 })).cursor;
  }

  /**
   * Writes the record that ends a settled task's budget, retrying a few times: Board already took
   * the settlement, so a lost record only leaves recovery to read Board's feed instead.
   */
  async function recordSettled(taskId: string, text: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await board.reply(taskId, { text, noSync: true });
        return;
      } catch (error) {
        if (attempt >= SETTLED_WRITES) {
          log(
            `task ${taskId} settlement not recorded (${errorText(error)}); recovery reads the feed`,
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }
  }

  /** Marks `work` as the task in hand until it ends. */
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

  /**
   * Asks claim-and-wait for the oldest ready task of the task kind in the channel, and works it.
   * Answers null when none came within the wait, the worker is stopping, or Board could not
   * answer; the caller then asks again.
   */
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
      if (error instanceof BoardError && error.status === 401) {
        const refused = options.boardRefused ?? {
          cause: `Board rejected the ${names.worker}'s credential (401)`,
          fix: `check the ${names.worker}'s Board access`,
        };
        halt("config", refused.cause, refused.fix);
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

  /** While idle, finds work through claim-and-wait, one task at a time, until stopped or halted. */
  async function findWork(): Promise<void> {
    while (!stopping.signal.aborted && !halted) {
      // After a failed model check nothing is claimed until a new check passes. Idle waiting
      // otherwise makes no model calls: the check runs only after a claim.
      if (modelDownUntil > 0) {
        await pause(Math.max(0, modelDownUntil - Date.now()), stopping.signal);
        if (stopping.signal.aborted) break;
        const check = await modelReady(stopping.signal);
        if (check && "refused" in check) {
          halt(check.refused.kind, check.refused.message, check.refused.fix);
          break;
        }
        if (check) continue;
      }
      const outcome = await serially(claimNext);
      // A task released by the trust re-check stays ready and claim-and-wait answers it first
      // again while it is the oldest: wait before asking, so it is not claimed in a tight loop.
      if (outcome?.outcome === "denied") {
        log(
          `waiting ${releasedBackoffMs / 1000}s before claiming again; while an untrusted task is the oldest ready one, trusted work waits behind it (cancel that task on Board to clear it)`,
        );
        await pause(releasedBackoffMs, stopping.signal);
      } else if (outcome?.outcome === "skipped") {
        // A transient failure (Board or the gateway could not answer): paused as an outage is,
        // never the release backoff, so trusted work is not held up a minute.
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
