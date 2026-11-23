import { createHash } from "node:crypto";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import {
  formatReviewResult,
  parseReviewReport,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import { ZodError } from "zod";
import {
  type AttemptRun,
  attemptEnd,
  attemptRecord,
  type Binding,
  type Budget,
  blockedEvidence,
  incompleteEvidence,
  readAttemptHistory,
} from "./review-attempts.ts";

/** What review analysis gets: a verified request, under a claim the runtime holds. */
export interface ReviewAnalysisInput {
  request: ReviewRequest;
  taskId: string;
  /** This review attempt; tag every Eve session of the attempt with it. */
  attemptId: string;
  /**
   * Aborted when the claim is lost, the review deadline passes or the worker stops: stop
   * reasoning, nothing will be accepted.
   */
  signal: AbortSignal;
  /** Records an Eve session as soon as it starts, so evidence names it however the attempt ends. */
  recordSession(sessionId: string): void;
}

/** The report analysis produces; the runtime binds it to the task, attempt and snapshot. */
export type ReviewAnalysisResult = Omit<ReviewReport, "schema" | "binding">;

/**
 * The analysis seam: review reasoning over one pinned PR snapshot. It never touches Board; the
 * lifecycle around it claims, renews, bounds, validates, stores and completes. Anything it throws
 * is a transient failure that a fresh attempt may retry, except a {@link ReviewAnalysisError}.
 */
export type ReviewAnalysis = (input: ReviewAnalysisInput) => Promise<ReviewAnalysisResult>;

/**
 * An analysis outcome no retry can fix. `auth`/`config`: the operator must log in or bootstrap
 * (the message says which credential or setting, never its value). `needs-input`: a person must
 * answer the message's question before the review can go on; an unavailable optional
 * specification is not one, it makes a general review.
 */
export class ReviewAnalysisError extends Error {
  readonly kind: "auth" | "config" | "needs-input";

  constructor(kind: "auth" | "config" | "needs-input", message: string) {
    super(message);
    this.name = "ReviewAnalysisError";
    this.kind = kind;
  }
}

export interface ReviewWorkerOptions {
  /** The reviewer's Board handle, acting as its profile. */
  board: Board;
  /** The review channel; tasks anywhere else are never worked. */
  channel: string;
  /**
   * The only producer whose review tasks are accepted: a principal ID (the bridge project's
   * production principal) matching a task's owner, or an actor ID (`<principal>+<profile>`)
   * matching who made it. Never a handle or display name.
   */
  trustedProducer: string;
  analysis: ReviewAnalysis;
  /** Lease asked for, in seconds; Board grants up to its cap (five minutes on Vercel's board). */
  leaseSeconds?: number;
  /** Ready-task discovery period, besides startup and the event listener. */
  scanIntervalMs?: number;
  /** Renewal period; by default a third of the lease Board actually granted. */
  renewIntervalMs?: number;
  /** A task's execution budget across all its attempts, from the first one's start. */
  deadlineMs?: number;
  /** Fresh attempts after the first, within the same budget. */
  transientRetries?: number;
  /** Pause before a retry, inside the budget. */
  retryDelayMs?: number;
  log?: (line: string) => void;
}

export type Consideration =
  | { outcome: "completed"; attemptId: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "blocked"; question: string }
  | { outcome: "denied"; reason: string }
  | { outcome: "skipped"; reason: string }
  | { outcome: "claim-lost"; attemptId: string; reason: string };

export interface ReviewWorker {
  /** Works one task referenced directly, after verifying it like discovered work. */
  consider(taskId: string): Promise<Consideration>;
  /** Looks for ready trusted tasks now and works them one at a time. */
  discover(): Promise<void>;
  /** Stops listening and discovery; a held claim is released for another worker. */
  stop(): Promise<void>;
}

const DEFAULT_LEASE_SECONDS = 300;
const DEFAULT_SCAN_INTERVAL_MS = 60_000;
const DEFAULT_DEADLINE_MS = 20 * 60_000;
const DEFAULT_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 10_000;
const LISTENER_RETRY_MS = 5_000;
/** Board keeps a task's failure, cancel or hold reason up to 1,000 characters. */
const REASON_MAX = 1_000;

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** A contract rejection as its reasons, without echoing the rejected values. */
function issues(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`)
      .join("; ");
  }
  return errorText(error);
}

/** Why the runtime stopped an attempt: enforced by code, whatever the model is doing. */
class AttemptStopped extends Error {
  readonly why: "claim-lost" | "deadline" | "stopping";

  constructor(why: "claim-lost" | "deadline" | "stopping", message: string) {
    super(message);
    this.name = "AttemptStopped";
    this.why = why;
  }
}

const stopOf = (signal: AbortSignal) =>
  signal.reason instanceof AttemptStopped
    ? signal.reason
    : new AttemptStopped("stopping", errorText(signal.reason));

/** The readable summary beside the full report attachment. */
function reportSummary(report: ReviewReport): string {
  const { binding, coverage } = report;
  const blocking = report.findings.filter((finding) => finding.severity === "blocking").length;
  const lines = [
    `Review report for ${binding.repository.fullName}#${binding.pullRequest.number} at ${binding.pullRequest.headSha} (${binding.attemptId}).`,
    "",
    `Verdict: ${report.verdict}. Confidence ${report.confidence.score}/5: ${report.confidence.rationale}`,
    `Coverage: standards ${coverage.standards}, spec ${coverage.spec}. Findings: ${report.findings.length} (${blocking} blocking).`,
    "",
    report.explanation,
  ];
  if (report.limitations.length > 0) {
    lines.push("", "Limitations:", ...report.limitations.map((limit) => `- ${limit}`));
  }
  if (report.sessions.length > 0) lines.push("", `Eve sessions: ${report.sessions.join(", ")}`);
  lines.push("", "The full structured report is attached as review-report.json.");
  // Board messages hold 10,000 characters; the attachment always carries everything.
  const text = lines.join("\n");
  return text.length > 9_000 ? `${text.slice(0, 8_900)}\n…(see the attached report)` : text;
}

/** Why a task is not this reviewer's to work, or null when it is. */
function untrusted(task: MessageView, channel: string, trustedProducer: string): string | null {
  if (!task.task) return "not a task";
  if (task.channel !== channel) return `channel ${task.channel} is not the review channel`;
  if (task.task.owner !== trustedProducer && task.task.by !== trustedProducer) {
    return `producer ${task.task.by} is not the trusted producer`;
  }
  if (task.from !== null) return "root was imported by sync, not written on Board";
  if (task.re !== null) return "not a thread root";
  if (task.labels.kind !== "review") return "not labelled kind=review";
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
 * The reviewer's deterministic Board lifecycle, inside the Eve application: it discovers ready
 * review tasks (at start, periodically and when the outbound event feed reports one), verifies
 * channel and producer before claiming, works one task at a time under a renewed lease, runs
 * analysis only after the claim, then accepts a validated report on the task and completes it.
 * Execution is bounded: one execution budget per task across its attempts, a fixed number of transient
 * retries, and immediate stops for auth/config failures and questions for a person. A lost
 * claim aborts analysis and nothing is accepted. Idle waiting makes no model calls.
 */
export function startReviewWorker(options: ReviewWorkerOptions): ReviewWorker {
  const { board, channel, trustedProducer, analysis } = options;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxAttempts = 1 + (options.transientRetries ?? DEFAULT_TRANSIENT_RETRIES);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const log = options.log ?? ((line: string) => console.log(`[board-worker] ${line}`));
  const stopping = new AbortController();
  /** Set when an auth/config failure means no further work can succeed until the operator acts. */
  let halted: string | null = null;
  /** Aborts the active attempt's analysis on shutdown. */
  let active: { abort: AbortController; claim: ClaimedTask } | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new Set<string>();
  const denied = new Set<string>();

  /** One task at a time: every consideration waits for the one before it. */
  function serially<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  }

  async function work(taskId: string): Promise<Consideration> {
    if (halted) return { outcome: "skipped", reason: `worker halted: ${halted}` };
    if (stopping.signal.aborted) return { outcome: "skipped", reason: "worker stopping" };
    const { message: root } = await board.thread(taskId, { limit: 1 });
    const why = untrusted(root, channel, trustedProducer);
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
    let request: ReviewRequest | null = null;
    let invalid = "";
    try {
      request = parseReviewTaskText(root.text);
    } catch (error) {
      invalid = error instanceof Error ? error.message.slice(0, 300) : "unreadable";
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
    const changed = untrusted(claim.task, channel, trustedProducer);
    if (changed || claim.task.text !== root.text) {
      await claim.release().catch(() => {});
      return { outcome: "denied", reason: changed ?? "task text changed while claiming" };
    }
    if (!request) {
      const reason = `review request is invalid: ${invalid}`;
      await claim.fail(reason).catch(() => {});
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    }
    return execute(claim, request);
  }

  /**
   * Keeps the claim while the task is worked: renews a third of the way through each granted lease
   * (never assuming more than Board granted) and enforces the review deadline. A lost claim, a
   * lease that ran out because renewals kept failing, or the deadline aborts the returned signal.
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
        return end(new AttemptStopped("deadline", "review deadline passed"));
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
  async function execute(claim: ClaimedTask, request: ReviewRequest): Promise<Consideration> {
    const taskId = claim.task.id;
    const actor = claim.task.task?.claim?.actor ?? "";
    const task = {
      taskId,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
      },
    };
    log(`task ${taskId} claimed (epoch ${claim.epoch}, lease until ${claim.until})`);
    // Elapsed time and retries carry over from earlier attempts on Board, by any process.
    const history = await readAttemptHistory(board, taskId, actor);
    const budgetStartedAt = history.startedAt ?? Date.now();
    const deadlineAt = budgetStartedAt + deadlineMs;
    const budget: Budget = {
      budgetStartedAt: new Date(budgetStartedAt).toISOString(),
      deadlineAt: new Date(deadlineAt).toISOString(),
      maxAttempts,
    };
    const attempts = history.attempts;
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
    /** Settles an unfinished task as failed, with INCOMPLETE evidence on the task. */
    const exhaust = async (cause: string, reason: string): Promise<Consideration> => {
      const at = attempts.at(-1)?.attemptId ?? `review-${taskId}`;
      // Establish ownership before writing evidence: a stale owner leaves nothing behind.
      if (!(await asOwner(() => claim.renew(leaseSeconds)))) return lost(at);
      await board.reply(taskId, {
        text: incompleteEvidence(task, reason, cause, budget, attempts),
        noSync: true,
      });
      if (!(await asOwner(() => claim.fail(reason.slice(0, REASON_MAX))))) return lost(at);
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    };

    try {
      for (;;) {
        const previous = attempts.at(-1);
        if (signal.aborted && stopOf(signal).why !== "deadline") {
          return lost(previous?.attemptId ?? `review-${taskId}`);
        }
        if (signal.aborted || Date.now() >= deadlineAt) {
          return exhaust(
            "deadline",
            `review deadline of ${deadlineMs / 60_000} minutes passed after ${attempts.length} attempt(s); review INCOMPLETE`,
          );
        }
        if (attempts.length >= maxAttempts) {
          return exhaust(
            "retries",
            `${attempts.length} attempts did not finish (${maxAttempts - 1} transient retries allowed); last: ${previous?.cause ?? previous?.outcome}; review INCOMPLETE`,
          );
        }
        const run: AttemptRun = {
          attemptId: `review-${taskId}-e${claim.epoch}-a${attempts.length + 1}`,
          attempt: attempts.length + 1,
          startedAt: new Date().toISOString(),
          outcome: "interrupted",
          cause: null,
          sessions: [],
        };
        attempts.push(run);
        const binding: Binding = { ...task, attemptId: run.attemptId };
        await board.reply(taskId, {
          text: attemptRecord(binding, run, budget, claim),
          noSync: true,
        });
        log(`task ${taskId} ${run.attemptId} started (attempt ${run.attempt} of ${maxAttempts})`);

        let result: ReviewAnalysisResult | null = null;
        try {
          result = await analysis({
            request,
            taskId,
            attemptId: run.attemptId,
            signal,
            recordSession: (sessionId) => {
              if (!run.sessions.includes(sessionId)) run.sessions.push(sessionId);
            },
          });
        } catch (error) {
          if (!signal.aborted) {
            if (error instanceof ReviewAnalysisError && error.kind === "needs-input") {
              run.outcome = "needs-input";
              run.cause = error.message.slice(0, 500);
              return block(claim, binding, run.cause, attempts, asOwner, lost);
            }
            if (error instanceof ReviewAnalysisError) {
              run.outcome = error.kind;
              run.cause = errorText(error);
              const settled = await exhaust(error.kind, `${error.kind}: ${run.cause}`);
              if (settled.outcome === "failed") {
                halted = `${error.kind} failure: ${run.cause}`;
                log(
                  `halted: ${halted}. Fix it (\`pnpm factory login\` or \`bootstrap\`) and restart the reviewer; queued tasks stay ready.`,
                );
              }
              return settled;
            }
            run.outcome = "transient";
            run.cause = `review analysis could not finish: ${errorText(error)}`;
          }
        }
        if (signal.aborted) {
          const stop = stopOf(signal);
          if (stop.why !== "deadline") return lost(run.attemptId);
          run.outcome = "deadline";
          run.cause = "review deadline passed during the attempt";
          continue;
        }

        let report: ReviewReport | null = null;
        if (result) {
          try {
            report = parseReviewReport({ schema: REVIEW_REPORT_SCHEMA, binding, ...result });
          } catch (error) {
            run.outcome = "transient";
            run.cause = `review analysis produced an invalid report: ${issues(error)}`;
          }
        }
        if (!report) {
          const retrying = attempts.length < maxAttempts && Date.now() < deadlineAt;
          await board.reply(taskId, {
            text: attemptEnd(run, retrying ? "Retrying in a fresh attempt." : "No retry left."),
            noSync: true,
          });
          log(`task ${taskId} ${run.attemptId} ended: ${run.cause}`);
          if (retrying && retryDelayMs > 0) await pause(retryDelayMs, signal);
          continue;
        }

        const accepted = await accept(claim, report, asOwner);
        if (!accepted) return lost(run.attemptId);
        run.outcome = "completed";
        return { outcome: "completed", attemptId: run.attemptId };
      }
    } finally {
      kept.stop();
      active = null;
    }
  }

  /** Stores the report on the task and completes it naming that report, as the claim's owner. */
  async function accept(
    claim: ClaimedTask,
    report: ReviewReport,
    asOwner: <T>(write: () => Promise<T>) => Promise<T | null>,
  ): Promise<boolean> {
    const taskId = claim.task.id;
    // Establish ownership again right before storing output: a stale owner stores nothing.
    const owned = await asOwner(() => claim.renew(leaseSeconds));
    if (!owned) return false;
    log(`task ${taskId} lease renewed before storing the report (until ${owned.until})`);
    const bytes = new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
    const file = await board.upload({
      data: bytes,
      name: "review-report.json",
      type: "application/json",
    });
    const reply = await board.reply(taskId, {
      text: reportSummary(report),
      attachments: [file],
      noSync: true,
    });
    // Completion under the claim accepts exactly this report; without it the reply is inert.
    const completed = await asOwner(() =>
      claim.complete(
        formatReviewResult({
          schema: REVIEW_RESULT_SCHEMA,
          attemptId: report.binding.attemptId,
          verdict: report.verdict,
          report: {
            message: reply.id,
            attachment: file.id,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        }),
      ),
    );
    if (!completed) return false;
    log(`task ${taskId} completed with report ${reply.id} (${report.verdict})`);
    return true;
  }

  /** Holds the task for a person with the question and the attempts' evidence; nothing is guessed. */
  async function block(
    claim: ClaimedTask,
    binding: Binding,
    question: string,
    attempts: AttemptRun[],
    asOwner: <T>(write: () => Promise<T>) => Promise<T | null>,
    lost: (attemptId: string) => Consideration,
  ): Promise<Consideration> {
    const taskId = claim.task.id;
    if (!(await asOwner(() => claim.renew(leaseSeconds)))) return lost(binding.attemptId);
    await board.reply(taskId, {
      text: blockedEvidence(binding, question, attempts),
      noSync: true,
    });
    const held = await asOwner(() =>
      claim.block(question.slice(0, REASON_MAX), { kind: "needs_input" }),
    );
    if (!held) return lost(binding.attemptId);
    log(`task ${taskId} blocked for a person: ${question}`);
    return { outcome: "blocked", question };
  }

  function consider(taskId: string): Promise<Consideration> {
    return serially(() => work(taskId)).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`task ${taskId} not worked: ${reason}`);
      return { outcome: "skipped", reason } as const;
    });
  }

  async function discover(): Promise<void> {
    if (stopping.signal.aborted || halted) return;
    let found: MessageView[];
    try {
      const page = await board.tasks.list({ channel, state: "ready", limit: 50 });
      found = page.tasks.map((summary) => summary.message);
    } catch (error) {
      log(`ready-task discovery failed: ${error instanceof Error ? error.message : error}`);
      return;
    }
    for (const task of found) {
      if (pending.has(task.id) || denied.has(task.id)) continue;
      pending.add(task.id);
      void consider(task.id).finally(() => pending.delete(task.id));
    }
    await queue;
  }

  async function listen(): Promise<void> {
    while (!stopping.signal.aborted) {
      try {
        for await (const event of board.events(
          { channel, label: { "board.task": "ready" } },
          { signal: stopping.signal },
        )) {
          if (halted) continue;
          const id = event.message?.re ?? event.message?.id;
          if (!id || pending.has(id) || event.message?.task?.state !== "ready") continue;
          pending.add(id);
          void consider(id).finally(() => pending.delete(id));
        }
      } catch (error) {
        if (stopping.signal.aborted) return;
        log(`event feed interrupted: ${error instanceof Error ? error.message : error}`);
        await new Promise((resolve) => setTimeout(resolve, LISTENER_RETRY_MS));
      }
    }
  }

  void discover();
  void listen();
  const scan = setInterval(
    () => void discover(),
    options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS,
  );
  scan.unref();

  return {
    consider,
    discover,
    async stop() {
      stopping.abort();
      clearInterval(scan);
      const held = active;
      if (held) {
        held.abort.abort(new AttemptStopped("stopping", "worker stopping"));
        await held.claim.release().catch(() => {});
      }
      await queue;
    },
  };
}
