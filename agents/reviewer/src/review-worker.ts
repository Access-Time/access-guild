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

/** What review analysis gets: a verified request, under a claim the runtime holds. */
export interface ReviewAnalysisInput {
  request: ReviewRequest;
  taskId: string;
  /** This review attempt; tag every Eve session of the attempt with it. */
  attemptId: string;
  /** Aborted when the claim is lost or the worker stops: stop reasoning, nothing will be accepted. */
  signal: AbortSignal;
}

/** The report analysis produces; the runtime binds it to the task, attempt and snapshot. */
export type ReviewAnalysisResult = Omit<ReviewReport, "schema" | "binding">;

/**
 * The analysis seam: review reasoning over one pinned PR snapshot. It never touches Board; the
 * lifecycle around it claims, renews, validates, stores and completes.
 */
export type ReviewAnalysis = (input: ReviewAnalysisInput) => Promise<ReviewAnalysisResult>;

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
  log?: (line: string) => void;
}

export type Consideration =
  | { outcome: "completed"; attemptId: string }
  | { outcome: "failed"; reason: string }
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
const LISTENER_RETRY_MS = 5_000;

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

type Binding = ReviewReport["binding"];

/** The attempt's record in the task thread: what is being reviewed, under which claim. */
function attemptRecord(binding: Binding, claim: ClaimedTask): string {
  const { repository, pullRequest } = binding;
  const record = { ...binding, claimEpoch: claim.epoch, leaseUntil: claim.until };
  return [
    `Review attempt ${binding.attemptId} started for ${repository.fullName}#${pullRequest.number} at ${pullRequest.headSha} (claim epoch ${claim.epoch}, lease until ${claim.until}).`,
    "",
    "```review-attempt",
    JSON.stringify(record, null, 2),
    "```",
  ].join("\n");
}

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

/**
 * The reviewer's deterministic Board lifecycle, inside the Eve application: it discovers ready
 * review tasks (at start, periodically and when the outbound event feed reports one), verifies
 * channel and producer before claiming, works one task at a time under a renewed lease, runs
 * analysis only after the claim, then accepts a validated report on the task and completes it.
 * A lost claim aborts analysis and nothing is accepted. Idle waiting makes no model calls.
 */
export function startReviewWorker(options: ReviewWorkerOptions): ReviewWorker {
  const { board, channel, trustedProducer, analysis } = options;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const log = options.log ?? ((line: string) => console.log(`[board-worker] ${line}`));
  const stopping = new AbortController();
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
    if (stopping.signal.aborted) return { outcome: "skipped", reason: "worker stopping" };
    const { message: root } = await board.thread(taskId, { limit: 1 });
    const why = untrusted(root, channel, trustedProducer);
    if (why) {
      if (!denied.has(taskId)) log(`task ${taskId} denied: ${why}`);
      denied.add(taskId);
      return { outcome: "denied", reason: why };
    }
    if (root.task?.state !== "ready") {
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
    return attempt(claim, request);
  }

  /**
   * Keeps the claim's lease while the attempt runs, renewing a third of the way through each
   * granted lease (never assuming more than Board granted). A lost claim, or a lease that ran out
   * because renewals kept failing, aborts the attempt.
   */
  function keepLease(claim: ClaimedTask, abort: AbortController): () => void {
    let until = Date.parse(claim.until);
    let timer: NodeJS.Timeout | undefined;
    const lose = (reason: string) => {
      log(`task ${claim.task.id} claim lost while working: ${reason}; stopping the attempt`);
      abort.abort(new Error(`claim lost: ${reason}`));
    };
    const schedule = () => {
      const granted = Math.max(until - Date.now(), 0);
      timer = setTimeout(renew, options.renewIntervalMs ?? Math.max(granted / 3, 1_000));
    };
    const renew = async () => {
      if (abort.signal.aborted) return;
      try {
        // Board answers the lease it granted, which may be shorter than asked.
        until = Date.parse((await claim.renew(leaseSeconds)).until);
      } catch (error) {
        if (error instanceof BoardError && error.code === "claim_lost") return lose(error.message);
        if (Date.now() >= until) return lose("lease expired while renewal failed");
        log(`task ${claim.task.id} renewal failed, retrying: ${errorText(error)}`);
      }
      if (!abort.signal.aborted) schedule();
    };
    schedule();
    return () => clearTimeout(timer);
  }

  async function attempt(claim: ClaimedTask, request: ReviewRequest): Promise<Consideration> {
    const taskId = claim.task.id;
    const attemptId = `review-${taskId}-e${claim.epoch}`;
    const abort = new AbortController();
    active = { abort, claim };
    const stopRenewing = keepLease(claim, abort);
    const lost = (): Consideration => {
      const reason = errorText(abort.signal.reason);
      log(`task ${taskId} ${attemptId} stopped (${reason}); nothing accepted`);
      return { outcome: "claim-lost", attemptId, reason };
    };
    /** A Board write as the claim's owner; a lost claim aborts the attempt and answers null. */
    const asOwner = async <T>(write: () => Promise<T>): Promise<T | null> => {
      try {
        return await write();
      } catch (error) {
        if (!(error instanceof BoardError && error.code === "claim_lost")) throw error;
        abort.abort(new Error(`claim lost: ${error.message}`));
        return null;
      }
    };
    const failAttempt = async (reason: string): Promise<Consideration> => {
      if (!(await asOwner(() => claim.fail(reason.slice(0, 500))))) return lost();
      log(`task ${taskId} failed: ${reason}`);
      return { outcome: "failed", reason };
    };
    const binding = {
      taskId,
      attemptId,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
      },
    };
    log(`task ${taskId} claimed (epoch ${claim.epoch}, lease until ${claim.until}); ${attemptId}`);
    try {
      await board.reply(taskId, { text: attemptRecord(binding, claim), noSync: true });

      let result: ReviewAnalysisResult;
      try {
        result = await analysis({ request, taskId, attemptId, signal: abort.signal });
      } catch (error) {
        if (abort.signal.aborted) return lost();
        return failAttempt(`review analysis could not finish: ${errorText(error)}`);
      }
      if (abort.signal.aborted) return lost();

      let report: ReviewReport;
      try {
        report = parseReviewReport({ schema: REVIEW_REPORT_SCHEMA, binding, ...result });
      } catch (error) {
        return failAttempt(`review analysis produced an invalid report: ${issues(error)}`);
      }

      // Establish ownership again right before storing output: a stale owner stores nothing.
      const owned = await asOwner(() => claim.renew(leaseSeconds));
      if (!owned) return lost();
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
            attemptId,
            verdict: report.verdict,
            report: {
              message: reply.id,
              attachment: file.id,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          }),
        ),
      );
      if (!completed) return lost();
      log(`task ${taskId} completed with report ${reply.id} (${report.verdict})`);
      return { outcome: "completed", attemptId };
    } finally {
      stopRenewing();
      active = null;
    }
  }

  function consider(taskId: string): Promise<Consideration> {
    return serially(() => work(taskId)).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`task ${taskId} not worked: ${reason}`);
      return { outcome: "skipped", reason } as const;
    });
  }

  async function discover(): Promise<void> {
    if (stopping.signal.aborted) return;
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
        held.abort.abort(new Error("worker stopping"));
        await held.claim.release().catch(() => {});
      }
      await queue;
    },
  };
}
