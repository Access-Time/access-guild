import type { ReviewReport } from "@access-guild/contracts/review-report";
import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";

/** What a review attempt is bound to: task, attempt, request, repository and PR snapshot. */
export type Binding = ReviewReport["binding"];

/**
 * How an attempt ended. `interrupted`: no end was recorded (its process stopped, crashed or lost
 * the claim). `transient`: analysis failed in a way a fresh attempt may not repeat. `unresumable`:
 * recovery could not continue its recorded sessions. `deadline`: the execution budget ran out
 * during it. `auth`/`config`: the operator must act. `needs-input`: a person must decide.
 * `model-unavailable`: the model endpoint could not serve the model, so the task was released
 * for any reviewer; it does not count against the retries or start the budget, and the time the
 * task then waits released does not spend the budget.
 * `completed`: its report was accepted.
 */
export type AttemptOutcome =
  | "interrupted"
  | "unresumable"
  | "transient"
  | "deadline"
  | "auth"
  | "config"
  | "access-refused"
  | "needs-input"
  | "model-unavailable"
  | "completed";

export interface AttemptRun {
  attemptId: string;
  /**
   * 1 for the budget's first attempt; each later one is a retry. An attempt released because the
   * model endpoint could not serve the model is no retry, so the attempt after it has its number.
   */
  attempt: number;
  startedAt: string;
  outcome: AttemptOutcome;
  cause: string | null;
  /** Eve sessions the attempt started, as far as they were recorded. */
  sessions: string[];
  /** The PR snapshot the attempt reviews, as its record states; null when unreadable. */
  snapshot: Snapshot | null;
}

/** What makes two attempts review the same thing: the request and its pinned commits. */
export interface Snapshot {
  requestId: string;
  headSha: string;
  baseSha: string;
}

/** Whether an attempt reviewed exactly `binding`'s request and PR snapshot. */
export function sameSnapshot(run: AttemptRun, binding: Omit<Binding, "attemptId">): boolean {
  return (
    run.snapshot?.requestId === binding.requestId &&
    run.snapshot.headSha === binding.pullRequest.headSha &&
    run.snapshot.baseSha === binding.pullRequest.baseSha
  );
}

/**
 * A review task's attempts within its current execution budget: those since the reviewer last
 * settled it unfinished (failed or held for a person), as its `review-settled` record says once
 * Board took the settlement, or as Board's feed shows when that record is missing: a person
 * reopened or unblocked the task after its INCOMPLETE or blocked evidence. Evidence alone ends
 * nothing, since a claim that ended before failing or holding the task leaves it behind. The budget runs from the first one's
 * start, so a restarted or replacement process continues the same budget and retry count instead
 * of resetting them. An attempt released because the model endpoint could not serve the model
 * neither starts the budget nor counts as a retry, and the time the task waits released because the
 * model endpoint could not serve the model does not spend the budget. A person reopening or unblocking the task starts a new execution budget.
 */
export interface AttemptHistory {
  /** Epoch milliseconds of the budget's first attempt, or null before any. */
  startedAt: number | null;
  attempts: AttemptRun[];
  /**
   * When the task was released because the model endpoint could not serve the model, in epoch
   * milliseconds, until the next attempt started or resumed (`to`), or still waiting (`to` null).
   */
  released: { from: number; to: number | null }[];
  /**
   * Reports stored on the task within the budget that no completion accepted yet and recovery
   * has not already turned down, oldest first.
   */
  reports: StoredReport[];
  /** What ended the task's previous budget, or null when this is its first. */
  previousBudget: { endedBy: BudgetEnd } | null;
}

/** A report a reviewer process stored on the task, before (or without) completing it. */
export interface StoredReport {
  attemptId: string;
  /** The reply carrying the report attachment and its readable summary. */
  message: string;
  attachment: string;
  /** SHA-256 of the attachment's bytes, as the storing process computed it. */
  sha256: string;
  /** Board's time of the reply. */
  storedAt: string;
  /** The claim the storing process held: its epoch and the lease it renewed just before storing. */
  claimEpoch: number;
  leaseUntil: string;
  /** Whether the storing claim renewed after the report landed, so it still held the task then. */
  confirmed: boolean;
}

/**
 * The record that ends a reply: its fence opens a line, and no line of its body opens another.
 * The runtime writes exactly one record per reply, always last, as pretty-printed JSON whose
 * strings escape newlines; text before it (a report's summary, a question, a cause) may quote
 * anything, fences included, and is never read as a record.
 */
const RECORD =
  /(?:^|\n)```(review-attempt|review-attempt-ended|review-attempt-resumed|review-released|review-session|review-report-stored|review-report-confirmed|review-report-rejected|review-settled|review-incomplete|review-blocked)\n((?:(?!```)[^\n]*\n)*?)```$/;
const PAGE = 200;
/** At most this many feed pages are read looking for a reopen or unblock. */
const FEED_PAGES = 100;

function blocks(text: string): { kind: string; data: Record<string, unknown> }[] {
  const [, kind, body] = text.match(RECORD) ?? [];
  if (!kind) return [];
  try {
    const data = JSON.parse(body ?? "") as unknown;
    if (data && typeof data === "object") return [{ kind, data: data as never }];
  } catch {
    // Not a record this reviewer wrote: ignored.
  }
  return [];
}

const text = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * Reads the task's current attempt history from the records `actor` wrote in its thread. Only the claiming
 * actor's own replies count: anyone may reply in the thread, and a forged record must not move a
 * budget or retry count.
 */
export async function readAttemptHistory(
  board: Board,
  channel: string,
  taskId: string,
  actor: string,
): Promise<AttemptHistory> {
  const replies: MessageView[] = [];
  // Oldest first: Board answers the replies after a message of the thread (the root, then the
  // last reply read); without one it would answer the newest. Its `cursor` is a feed position,
  // not a message to read on from.
  for (let after = taskId; ; ) {
    const page = await board.thread(taskId, { limit: PAGE, after });
    replies.push(...page.replies);
    const last = page.replies.at(-1)?.id;
    if (page.replies.length < PAGE || !last || last === after) break;
    after = last;
  }
  const mine = replies.filter((reply) => reply.by.actor === actor);
  // The current budget starts after the last settlement Board took: a `review-settled` record,
  // or else the newest INCOMPLETE/blocked evidence since then whose settlement a person undid.
  let start = 0;
  let unsettled: { index: number; feedCursor: string | null }[] = [];
  mine.forEach((reply, index) => {
    for (const { kind, data } of blocks(reply.text)) {
      if (kind === "review-settled") {
        start = index + 1;
        unsettled = [];
      } else if (kind === "review-incomplete" || kind === "review-blocked") {
        unsettled.push({ index, feedCursor: text(data.feedCursor) });
      }
    }
  });
  let previousBudget: AttemptHistory["previousBudget"] =
    start > 0 ? { endedBy: "review-settled" } : null;
  // Newest first: a reopen found reading from an earlier evidence's position, once none followed
  // the later evidence, came before that later evidence, so it undid the earlier settlement.
  for (const evidence of unsettled.reverse()) {
    const undone = await undoneSince(board, channel, taskId, evidence.feedCursor);
    if (undone) {
      start = evidence.index + 1;
      previousBudget = { endedBy: undone };
      break;
    }
  }
  return { ...foldHistory(mine.slice(start)), previousBudget };
}

/** What ended a task's previous execution budget, as recovery established it. */
export type BudgetEnd = "review-settled" | "task.reopened" | "task.unblocked" | "cursor_expired";

/**
 * What undid a fail or hold since `feedCursor`, the feed position the reviewer took just before
 * writing INCOMPLETE or blocked evidence, or null when nothing did. Board keeps no transition
 * history on a task (a reopened or unblocked task reads exactly like one whose claim lapsed), but
 * its event feed records `task.reopened` and `task.unblocked`, which only follow a fail or hold
 * that took effect. Vercel's board keeps a task's changes in the feed 30 days and answers a
 * cursor past that 410 `cursor_expired`: evidence that old counts as undone, since a claim whose
 * fail or hold was refused is followed by the next claim within minutes whenever a reviewer
 * runs. Any other error is thrown: nothing is decided on a read that failed.
 */
async function undoneSince(
  board: Board,
  channel: string,
  taskId: string,
  feedCursor: string | null,
): Promise<BudgetEnd | null> {
  if (!feedCursor) return null;
  for (let after = feedCursor, pages = 0; pages < FEED_PAGES; pages++) {
    let page: Awaited<ReturnType<Board["poll"]>>;
    try {
      // The channel's whole feed: Vercel's board reads on from its own channel cursor only for a
      // read naming the channel alone (with `re` too it refuses the cursor), so this task's events
      // are picked out here.
      page = await board.poll({ channel, after, wait: 0 });
    } catch (error) {
      if (error instanceof BoardError && error.status === 410 && error.code === "cursor_expired") {
        return "cursor_expired";
      }
      throw error;
    }
    const event = page.events.find(
      ({ type, message }) =>
        message?.id === taskId && (type === "task.reopened" || type === "task.unblocked"),
    );
    if (event) return event.type as BudgetEnd;
    // Caught up: an empty page that moves no further.
    if (page.events.length === 0 && (!page.cursor || page.cursor === after)) return null;
    after = page.cursor;
  }
  return null;
}

/** One execution budget's attempts and stored reports, from its records in thread order. */
function foldHistory(replies: MessageView[]): Omit<AttemptHistory, "previousBudget"> {
  const history: Omit<AttemptHistory, "previousBudget"> = {
    startedAt: null,
    attempts: [],
    released: [],
    reports: [],
  };
  const budgetStarts = new Map<string, number>();
  /** Ends a release still waiting: the task was worked again from `at`. */
  const workedAgain = (at: number) => {
    const open = history.released.at(-1);
    if (open && open.to === null && Number.isFinite(at)) open.to = Math.max(at, open.from);
  };
  for (const reply of replies) {
    for (const { kind, data } of blocks(reply.text)) {
      if (kind === "review-released") {
        const releasedAt = Date.parse(text(data.releasedAt) ?? reply.createdAt);
        if (!Number.isFinite(releasedAt)) continue;
        workedAgain(releasedAt);
        history.released.push({ from: releasedAt, to: null });
      } else if (kind === "review-report-stored") {
        const attemptId = text(data.attemptId);
        const sha256 = text(data.sha256);
        const leaseUntil = text(data.leaseUntil);
        const attachment = reply.attachments[0]?.id;
        const claimEpoch = typeof data.claimEpoch === "number" ? data.claimEpoch : null;
        if (!attemptId || !sha256 || !leaseUntil || !attachment || claimEpoch === null) continue;
        history.reports.push({
          attemptId,
          message: reply.id,
          attachment,
          sha256,
          storedAt: reply.createdAt,
          claimEpoch,
          leaseUntil,
          confirmed: false,
        });
      } else if (kind === "review-report-confirmed") {
        for (const stored of history.reports) {
          if (stored.message === data.message && stored.claimEpoch === data.claimEpoch) {
            stored.confirmed = true;
          }
        }
      } else if (kind === "review-report-rejected") {
        history.reports = history.reports.filter((stored) => stored.message !== data.message);
      } else if (kind === "review-attempt") {
        const attemptId = text(data.attemptId);
        const startedAt = text(data.startedAt);
        if (!attemptId || !startedAt) continue;
        budgetStarts.set(attemptId, Date.parse(text(data.budgetStartedAt) ?? startedAt));
        workedAgain(Date.parse(startedAt));
        const pullRequest = (data.pullRequest ?? {}) as Record<string, unknown>;
        const requestId = text(data.requestId);
        const headSha = text(pullRequest.headSha);
        const baseSha = text(pullRequest.baseSha);
        history.attempts.push({
          attemptId,
          // Earlier attempts' ends precede this record, so a released one is known by now.
          attempt: history.attempts.filter((run) => run.outcome !== "model-unavailable").length + 1,
          startedAt,
          outcome: "interrupted",
          cause: null,
          sessions: [],
          snapshot: requestId && headSha && baseSha ? { requestId, headSha, baseSha } : null,
        });
      } else {
        const run = history.attempts.find((attempt) => attempt.attemptId === data.attemptId);
        if (!run) continue;
        if (kind === "review-session") {
          const session = text(data.sessionId);
          if (session && !run.sessions.includes(session)) run.sessions.push(session);
        } else if (kind === "review-attempt-resumed") {
          // Continued under a later claim: open again until an end is recorded.
          workedAgain(Date.parse(text(data.resumedAt) ?? reply.createdAt));
          run.outcome = "interrupted";
          run.cause = null;
        } else if (kind === "review-attempt-ended") {
          run.outcome = (text(data.outcome) as AttemptOutcome | null) ?? run.outcome;
          run.cause = text(data.cause);
          const ended = Array.isArray(data.sessions) ? data.sessions.filter((s) => !!text(s)) : [];
          for (const session of ended) {
            if (!run.sessions.includes(session)) run.sessions.push(session);
          }
        }
      }
    }
  }
  // The budget runs from the first attempt that reached the model: one released because the model
  // endpoint could not serve the model spent nothing of it.
  const first = history.attempts.find((run) => run.outcome !== "model-unavailable");
  history.startedAt = first ? (budgetStarts.get(first.attemptId) ?? null) : null;
  return history;
}

/**
 * How long the task waited released because the model endpoint could not serve the model, after
 * the budget started at `budgetStartedAt` and until `now`. The deadline moves on by this much: the
 * budget bounds working the task, not an outage of the model.
 */
export function releasedMs(
  released: AttemptHistory["released"],
  budgetStartedAt: number,
  now: number,
): number {
  let total = 0;
  for (const { from, to } of released) {
    total += Math.max((to ?? now) - Math.max(from, budgetStartedAt), 0);
  }
  return total;
}

const fenced = (kind: string, data: unknown) =>
  ["```" + kind, JSON.stringify(data, null, 2), "```"].join("\n");

const target = ({ repository, pullRequest }: Pick<Binding, "repository" | "pullRequest">) =>
  `${repository.fullName}#${pullRequest.number} at ${pullRequest.headSha}`;

/** Board messages hold 10,000 characters; a message with a record stays well inside. */
const MESSAGE_MAX = 9_000;
/** The most of a message its record may take, leaving room for the readable text before it. */
const RECORD_MAX = 7_000;
/** Record fields of free text, which may be cut; identifiers and digests never are. */
const FREE_TEXT = new Set(["cause", "reason", "question"]);

/**
 * `data` shrunk, however deep: free-text fields cut to `text` characters and `sessions` lists
 * keeping their latest `sessions` entries, the rest counted in `sessionsOmitted`. Every session
 * also has its own `review-session` record.
 */
function shrunk(data: unknown, text: number, sessions = Number.POSITIVE_INFINITY): unknown {
  if (Array.isArray(data)) return data.map((item) => shrunk(item, text, sessions));
  if (!data || typeof data !== "object") return data;
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(data)) {
    if (FREE_TEXT.has(key) && typeof value === "string" && value.length > text) {
      entries.push([key, `${value.slice(0, text - 1)}…`]);
    } else if (key === "sessions" && Array.isArray(value) && value.length > sessions) {
      entries.push([key, value.slice(-sessions)], ["sessionsOmitted", value.length - sessions]);
    } else {
      entries.push([key, shrunk(value, text, sessions)]);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * A message ending in a record that always parses whole and fits a Board message: when it would
 * not fit, the record's free text is cut first, then its session lists keep only their latest
 * entries, then its oldest attempts are left out (counted in `attemptsOmitted`), and the readable
 * text before it is truncated to whatever room is left. The fence itself is never cut.
 */
function withRecord(prose: string[], kind: string, data: Record<string, unknown>): string {
  const attempts = Array.isArray(data.attempts) ? data.attempts : [];
  const shapes: (() => unknown)[] = [
    () => data,
    () => shrunk(data, 300),
    () => shrunk(data, 120),
    ...[20, 5, 1].map((sessions) => () => shrunk(data, 40, sessions)),
    ...attempts.slice(1).map((_, dropped) => () => {
      const kept = attempts.slice(dropped + 1);
      return shrunk({ ...data, attempts: kept, attemptsOmitted: dropped + 1 }, 40, 1);
    }),
  ];
  let record = "";
  for (const shape of shapes) {
    record = fenced(kind, shape());
    if (record.length <= RECORD_MAX) break;
  }
  const text = prose.join("\n");
  const room = Math.max(MESSAGE_MAX - record.length - 2, 0);
  const readable =
    text.length <= room ? text : room > 40 ? `${text.slice(0, room - 20)}\n…(truncated)` : "";
  return `${readable}\n\n${record}`;
}

export interface Budget {
  budgetStartedAt: string;
  /** The budget's start plus the review deadline and the time the task waited released. */
  deadlineAt: string;
  maxAttempts: number;
}

/** The attempt's record in the task thread, written before analysis starts. */
export function attemptRecord(
  binding: Binding,
  run: AttemptRun,
  budget: Budget,
  claim: ClaimedTask,
  previousBudget: AttemptHistory["previousBudget"] = null,
): string {
  const retry = run.attempt > 1 ? ` (retry ${run.attempt - 1} of ${budget.maxAttempts - 1})` : "";
  // A budget's first attempt says what ended the one before it, as recovery established it.
  const after =
    run.attempt === 1 && previousBudget
      ? ` A new execution budget: the previous one ended with ${previousBudget.endedBy}.`
      : "";
  return [
    `Review attempt ${binding.attemptId}${retry} started for ${target(binding)} (claim epoch ${claim.epoch}, lease until ${claim.until}). Execution budget until ${budget.deadlineAt}.${after}`,
    "",
    fenced("review-attempt", {
      ...binding,
      attempt: run.attempt,
      startedAt: run.startedAt,
      budgetStartedAt: budget.budgetStartedAt,
      deadlineAt: budget.deadlineAt,
      claimEpoch: claim.epoch,
      leaseUntil: claim.until,
      ...(after ? { previousBudget } : {}),
    }),
  ].join("\n");
}

/** An Eve session of the attempt, recorded as soon as it starts so recovery can find it. */
export function sessionRecord(attemptId: string, sessionId: string): string {
  return [
    `Review attempt ${attemptId} started Eve session ${sessionId}.`,
    "",
    fenced("review-session", { attemptId, sessionId }),
  ].join("\n");
}

/**
 * An interrupted attempt continued under a new claim of the same task and snapshot, reattaching
 * to its recorded sessions rather than reasoning again. Not a new attempt: no retry is spent.
 */
export function resumeRecord(binding: Binding, run: AttemptRun, claim: ClaimedTask): string {
  return withRecord(
    [
      `Review attempt ${binding.attemptId} resumed for ${target(binding)} under claim epoch ${claim.epoch} (lease until ${claim.until}), continuing Eve session(s) ${run.sessions.join(", ")}.`,
    ],
    "review-attempt-resumed",
    {
      attemptId: binding.attemptId,
      resumedAt: new Date().toISOString(),
      sessions: run.sessions,
      claimEpoch: claim.epoch,
      leaseUntil: claim.until,
    },
  );
}

/**
 * The machine-readable part of a stored report's summary: which attempt and claim stored it, under
 * which lease, and the digest of its bytes. Recovery needs it to tell a report stored by a valid
 * owner from a stale one's.
 */
export function storedReportRecord(
  attemptId: string,
  sha256: string,
  claim: { epoch: number; until: string },
): string {
  return fenced("review-report-stored", {
    attemptId,
    sha256,
    claimEpoch: claim.epoch,
    leaseUntil: claim.until,
  });
}

/**
 * Proof that the claim which stored a report still held the task after the report landed: it
 * renewed successfully afterwards. Board ends a claim for good (release, hold, cancel, failure,
 * expiry, another owner), so a report stored after its claim ended never gets one.
 */
export function confirmedReportRecord(
  attemptId: string,
  message: string,
  claim: { epoch: number; until: string },
): string {
  return [
    `Review report ${message} of attempt ${attemptId} was stored under claim epoch ${claim.epoch}, which still held the task afterwards (lease until ${claim.until}).`,
    "",
    fenced("review-report-confirmed", {
      attemptId,
      message,
      claimEpoch: claim.epoch,
      leaseUntil: claim.until,
    }),
  ].join("\n");
}

/**
 * Provenance of a report accepted on recovery: stored by an earlier claim of the task that never
 * completed it, validated and accepted by this claim without repeating the review.
 */
export function reconciledRecord(stored: StoredReport, claim: ClaimedTask): string {
  return [
    `Accepting review report ${stored.message} of attempt ${stored.attemptId} on recovery: it was stored under claim epoch ${stored.claimEpoch} before that lease ended, but the task was never completed. Validated against this task and snapshot under claim epoch ${claim.epoch}; the review is not repeated.`,
    "",
    fenced("review-reconciled", {
      attemptId: stored.attemptId,
      report: { message: stored.message, attachment: stored.attachment, sha256: stored.sha256 },
      storedAt: stored.storedAt,
      storedUnderEpoch: stored.claimEpoch,
      storedLeaseUntil: stored.leaseUntil,
      claimEpoch: claim.epoch,
    }),
  ].join("\n");
}

/** Why recovery will never accept a stored report; later recoveries skip it. */
export function rejectedReportRecord(stored: StoredReport, why: string): string {
  return [
    `Review report ${stored.message} of attempt ${stored.attemptId} is not accepted: ${why}. It stays in the thread as history only.`,
    "",
    fenced("review-report-rejected", {
      attemptId: stored.attemptId,
      message: stored.message,
      reason: why,
    }),
  ].join("\n");
}

/**
 * The task went back to ready because the model endpoint could not serve the model. Written once
 * the budget has started, so the time until the task is worked again does not spend it.
 */
export function releasedRecord(cause: string, releasedAt: string): string {
  return withRecord(
    [
      `Review task released at ${releasedAt}: ${cause}. Any reviewer may take it; the execution budget does not run while it waits.`,
    ],
    "review-released",
    { releasedAt, cause },
  );
}

/** How an attempt ended, when it ends without an accepted report. */
export function attemptEnd(run: AttemptRun, next: string): string {
  return withRecord(
    [
      `Review attempt ${run.attemptId} ended (${run.outcome}): ${run.cause ?? "no cause recorded"}. ${next}`,
    ],
    "review-attempt-ended",
    { attemptId: run.attemptId, outcome: run.outcome, cause: run.cause, sessions: run.sessions },
  );
}

const attemptLines = (attempts: AttemptRun[]) =>
  attempts.map(
    (run) =>
      `- ${run.attemptId}: ${run.outcome}${run.cause ? ` (${run.cause})` : ""}${run.sessions.length > 0 ? `; sessions ${run.sessions.join(", ")}` : ""}`,
  );

/**
 * The evidence a review task keeps when execution could not finish: the verdict is INCOMPLETE,
 * nothing was reviewed to a conclusion, and no report is accepted. Distinct from a completed
 * review whose code verdict is FAIL.
 */
export function incompleteEvidence(
  binding: Omit<Binding, "attemptId">,
  reason: string,
  cause: string,
  budget: Budget,
  attempts: AttemptRun[],
  feedCursor: string,
): string {
  return withRecord(
    [
      `Review of ${target(binding)} could not finish: ${reason}`,
      "",
      "Verdict: INCOMPLETE. The change was not reviewed to a conclusion and no report is accepted.",
      "",
      "Attempts:",
      ...attemptLines(attempts),
    ],
    "review-incomplete",
    {
      ...binding,
      verdict: "INCOMPLETE",
      cause,
      reason,
      budgetStartedAt: budget.budgetStartedAt,
      deadlineAt: budget.deadlineAt,
      attempts,
      feedCursor,
    },
  );
}

/**
 * The end of an execution budget: written only after Board failed or held the task under this
 * claim, so a budget never resets on evidence a refused settlement left behind. When it is
 * missing (the process died or Board refused every write after settling), recovery ends the
 * budget at the evidence once Board's feed shows a person reopened or unblocked the task.
 */
export function settledRecord(
  outcome: "failed" | "blocked",
  attemptId: string,
  claim: { epoch: number },
): string {
  return [
    `Review task settled as ${outcome} under claim epoch ${claim.epoch}; reopening or unblocking it starts a new execution budget.`,
    "",
    fenced("review-settled", { outcome, attemptId, claimEpoch: claim.epoch }),
  ].join("\n");
}

/** The question a person must answer before the review can go on, with the attempt's evidence. */
export function blockedEvidence(
  binding: Binding,
  question: string,
  attempts: AttemptRun[],
  feedCursor: string,
): string {
  return withRecord(
    [
      `Review of ${target(binding)} needs a person: ${question}`,
      "",
      "The reviewer does not guess this. Answer in this thread and unblock the task to review again.",
      "",
      "Attempts:",
      ...attemptLines(attempts),
    ],
    "review-blocked",
    { ...binding, question, attempts, feedCursor },
  );
}
