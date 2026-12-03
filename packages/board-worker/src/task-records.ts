import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import type { Binding, Snapshot, Subject, TaskType } from "./task-type.ts";

/**
 * How an attempt ended. `interrupted`: no end was recorded (its process stopped, crashed or lost
 * the claim). `transient`: the attempt failed in a way a fresh attempt may not repeat.
 * `unresumable`: recovery could not continue its recorded sessions. `deadline`: the execution
 * budget ran out during it. `auth`/`config`: the operator must act. `access-refused`: the task's
 * own input was refused. `needs-input`: a person must decide. `model-unavailable`: the model
 * endpoint could not serve the model, so the task was released for any worker; it does not count
 * against the retries or start the budget, and the time the task then waits released does not
 * spend the budget. `completed`: its result was accepted.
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
  /** The snapshot the attempt works, as its record states; null when unreadable. */
  snapshot: Snapshot | null;
}

/** Whether two snapshots are the same plain JSON value; an unreadable one matches nothing. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/**
 * A task's attempts within its current execution budget: those since the worker last settled it
 * unfinished (failed or held for a person), as its `<kind>-settled` record says once Board took
 * the settlement, or as Board's feed shows when that record is missing: a person reopened or
 * unblocked the task after its INCOMPLETE or blocked evidence. Evidence alone ends nothing, since
 * a claim that ended before failing or holding the task leaves it behind. The budget runs from the
 * first attempt's start, so a restarted or replacement process continues the same budget and retry
 * count instead of resetting them. An attempt released because the model endpoint could not serve
 * the model neither starts the budget nor counts as a retry, and the time the task waits released
 * does not spend the budget. A person reopening or unblocking the task starts a new budget.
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
   * Results stored on the task within the budget that no completion accepted yet and recovery
   * has not already turned down, oldest first.
   */
  results: StoredResult[];
  /** What ended the task's previous budget, or null when this is its first. */
  previousBudget: { endedBy: BudgetEnd } | null;
}

/**
 * What ended a task's previous execution budget, as recovery established it: the worker's own
 * `<kind>-settled` record, or Board's `task.reopened`, `task.unblocked` or `cursor_expired`.
 */
export type BudgetEnd = string;

/** A result a worker process stored on the task, before (or without) completing it. */
export interface StoredResult {
  attemptId: string;
  /** The reply carrying the result attachment and its readable summary. */
  message: string;
  attachment: string;
  /** SHA-256 of the attachment's bytes, as the storing process computed it. */
  sha256: string;
  /** Board's time of the reply. */
  storedAt: string;
  /** The claim the storing process held: its epoch and the lease it renewed just before storing. */
  claimEpoch: number;
  leaseUntil: string;
  /** Whether the storing claim renewed after the result landed, so it still held the task then. */
  confirmed: boolean;
}

export interface Budget {
  budgetStartedAt: string;
  /** The budget's start plus the deadline and the time the task waited released. */
  deadlineAt: string;
  maxAttempts: number;
}

const PAGE = 200;
/** At most this many feed pages are read looking for a reopen or unblock. */
const FEED_PAGES = 100;
/** Board messages hold 10,000 characters; a message with a record stays well inside. */
const MESSAGE_MAX = 9_000;
/** The most of a message its record may take, leaving room for the readable text before it. */
const RECORD_MAX = 7_000;
/** Record fields of free text, which may be cut; identifiers and digests never are. */
const FREE_TEXT = new Set(["cause", "reason", "question"]);

const text = (value: unknown) => (typeof value === "string" ? value : null);

const fenced = (kind: string, data: unknown) =>
  [`\`\`\`${kind}`, JSON.stringify(data, null, 2), "```"].join("\n");

/**
 * `data` shrunk, however deep: free-text fields cut to `text` characters and `sessions` lists
 * keeping their latest `sessions` entries, the rest counted in `sessionsOmitted`. Every session
 * also has its own `<kind>-session` record.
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

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The task type's words that records and their reply text use. */
export type RecordWords<S extends Subject> = Pick<
  TaskType<unknown, S, unknown, unknown>,
  "kind" | "names" | "describe" | "snapshot"
>;

/**
 * The records a Board worker writes in a task's thread and reads back on every claim, for one task
 * type: their kinds are the type's `kind` with a fixed suffix (`review-attempt`, …), and the
 * reply text around them uses the type's words. Every reply the worker writes ends with exactly
 * one record, as pretty-printed JSON whose strings escape newlines; text before it (a result's
 * summary, a question, a cause) may quote anything, fences included, and is never read as a
 * record.
 */
export function taskRecords<S extends Subject>(type: RecordWords<S>) {
  const { kind, names } = type;
  const Kind = kind.charAt(0).toUpperCase() + kind.slice(1);
  const result = names.result;
  const k = {
    attempt: `${kind}-attempt`,
    ended: `${kind}-attempt-ended`,
    resumed: `${kind}-attempt-resumed`,
    released: `${kind}-released`,
    session: `${kind}-session`,
    stored: `${kind}-${result}-stored`,
    confirmed: `${kind}-${result}-confirmed`,
    rejected: `${kind}-${result}-rejected`,
    reconciled: `${kind}-reconciled`,
    settled: `${kind}-settled`,
    incomplete: `${kind}-incomplete`,
    blocked: `${kind}-blocked`,
  };
  /**
   * The record that ends a reply: its fence opens a line, and no line of its body opens another.
   * `<kind>-reconciled` is written for people and never read back.
   */
  const RECORD = new RegExp(
    `(?:^|\\n)\`\`\`(${[
      k.attempt,
      k.ended,
      k.resumed,
      k.released,
      k.session,
      k.stored,
      k.confirmed,
      k.rejected,
      k.settled,
      k.incomplete,
      k.blocked,
    ]
      .map(escaped)
      .join("|")})\\n((?:(?!\`\`\`)[^\\n]*\\n)*?)\`\`\`$`,
  );

  function blocks(text: string): { kind: string; data: Record<string, unknown> }[] {
    const [, kind, body] = text.match(RECORD) ?? [];
    if (!kind) return [];
    try {
      const data = JSON.parse(body ?? "") as unknown;
      if (data && typeof data === "object") return [{ kind, data: data as never }];
    } catch {
      // Not a record this worker wrote: ignored.
    }
    return [];
  }

  const target = (subject: S) => type.describe(subject);

  /**
   * What undid a fail or hold since `feedCursor`, the feed position the worker took just before
   * writing INCOMPLETE or blocked evidence, or null when nothing did. Board keeps no transition
   * history on a task (a reopened or unblocked task reads exactly like one whose claim lapsed), but
   * its event feed records `task.reopened` and `task.unblocked`, which only follow a fail or hold
   * that took effect. Vercel's board keeps a task's changes in the feed 30 days and answers a
   * cursor past that 410 `cursor_expired`: evidence that old counts as undone, since a claim whose
   * fail or hold was refused is followed by the next claim within minutes whenever a worker runs.
   * Any other error is thrown: nothing is decided on a read that failed.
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
        // read naming the channel alone (with `re` too it refuses the cursor), so this task's
        // events are picked out here.
        page = await board.poll({ channel, after, wait: 0 });
      } catch (error) {
        if (
          error instanceof BoardError &&
          error.status === 410 &&
          error.code === "cursor_expired"
        ) {
          return "cursor_expired";
        }
        throw error;
      }
      const event = page.events.find(
        ({ type, message }) =>
          message?.id === taskId && (type === "task.reopened" || type === "task.unblocked"),
      );
      if (event) return event.type;
      // Caught up: an empty page that moves no further.
      if (page.events.length === 0 && (!page.cursor || page.cursor === after)) return null;
      after = page.cursor;
    }
    return null;
  }

  /** One execution budget's attempts and stored results, from its records in thread order. */
  function foldHistory(replies: MessageView[]): Omit<AttemptHistory, "previousBudget"> {
    const history: Omit<AttemptHistory, "previousBudget"> = {
      startedAt: null,
      attempts: [],
      released: [],
      results: [],
    };
    const budgetStarts = new Map<string, number>();
    /** Ends a release still waiting: the task was worked again from `at`. */
    const workedAgain = (at: number) => {
      const open = history.released.at(-1);
      if (open && open.to === null && Number.isFinite(at)) open.to = Math.max(at, open.from);
    };
    for (const reply of replies) {
      for (const { kind, data } of blocks(reply.text)) {
        if (kind === k.released) {
          const releasedAt = Date.parse(text(data.releasedAt) ?? reply.createdAt);
          if (!Number.isFinite(releasedAt)) continue;
          workedAgain(releasedAt);
          history.released.push({ from: releasedAt, to: null });
        } else if (kind === k.stored) {
          const attemptId = text(data.attemptId);
          const sha256 = text(data.sha256);
          const leaseUntil = text(data.leaseUntil);
          const attachment = reply.attachments[0]?.id;
          const claimEpoch = typeof data.claimEpoch === "number" ? data.claimEpoch : null;
          if (!attemptId || !sha256 || !leaseUntil || !attachment || claimEpoch === null) continue;
          history.results.push({
            attemptId,
            message: reply.id,
            attachment,
            sha256,
            storedAt: reply.createdAt,
            claimEpoch,
            leaseUntil,
            confirmed: false,
          });
        } else if (kind === k.confirmed) {
          for (const stored of history.results) {
            if (stored.message === data.message && stored.claimEpoch === data.claimEpoch) {
              stored.confirmed = true;
            }
          }
        } else if (kind === k.rejected) {
          history.results = history.results.filter((stored) => stored.message !== data.message);
        } else if (kind === k.attempt) {
          const attemptId = text(data.attemptId);
          const startedAt = text(data.startedAt);
          if (!attemptId || !startedAt) continue;
          budgetStarts.set(attemptId, Date.parse(text(data.budgetStartedAt) ?? startedAt));
          workedAgain(Date.parse(startedAt));
          history.attempts.push({
            attemptId,
            // Earlier attempts' ends precede this record, so a released one is known by now.
            attempt:
              history.attempts.filter((run) => run.outcome !== "model-unavailable").length + 1,
            startedAt,
            outcome: "interrupted",
            cause: null,
            sessions: [],
            snapshot: type.snapshot(data),
          });
        } else {
          const run = history.attempts.find((attempt) => attempt.attemptId === data.attemptId);
          if (!run) continue;
          if (kind === k.session) {
            const session = text(data.sessionId);
            if (session && !run.sessions.includes(session)) run.sessions.push(session);
          } else if (kind === k.resumed) {
            // Continued under a later claim: open again until an end is recorded.
            workedAgain(Date.parse(text(data.resumedAt) ?? reply.createdAt));
            run.outcome = "interrupted";
            run.cause = null;
          } else if (kind === k.ended) {
            run.outcome = (text(data.outcome) as AttemptOutcome | null) ?? run.outcome;
            run.cause = text(data.cause);
            const ended = Array.isArray(data.sessions)
              ? data.sessions.filter((s) => !!text(s))
              : [];
            for (const session of ended) {
              if (!run.sessions.includes(session)) run.sessions.push(session);
            }
          }
        }
      }
    }
    // The budget runs from the first attempt that reached the model: one released because the
    // model endpoint could not serve the model spent nothing of it.
    const first = history.attempts.find((run) => run.outcome !== "model-unavailable");
    history.startedAt = first ? (budgetStarts.get(first.attemptId) ?? null) : null;
    return history;
  }

  const attemptLines = (attempts: AttemptRun[]) =>
    attempts.map(
      (run) =>
        `- ${run.attemptId}: ${run.outcome}${run.cause ? ` (${run.cause})` : ""}${run.sessions.length > 0 ? `; sessions ${run.sessions.join(", ")}` : ""}`,
    );

  return {
    /** The record kind ending a settled task's budget, as `AttemptHistory.previousBudget` names it. */
    settledKind: k.settled,

    /**
     * Reads the task's current attempt history from the records `actor` wrote in its thread. Only
     * the claiming actor's own replies count: anyone may reply in the thread, and a forged record
     * must not move a budget or retry count.
     */
    async readAttemptHistory(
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
      // The current budget starts after the last settlement Board took: a `<kind>-settled`
      // record, or else the newest INCOMPLETE/blocked evidence since then whose settlement a
      // person undid.
      let start = 0;
      let unsettled: { index: number; feedCursor: string | null }[] = [];
      mine.forEach((reply, index) => {
        for (const { kind, data } of blocks(reply.text)) {
          if (kind === k.settled) {
            start = index + 1;
            unsettled = [];
          } else if (kind === k.incomplete || kind === k.blocked) {
            unsettled.push({ index, feedCursor: text(data.feedCursor) });
          }
        }
      });
      let previousBudget: AttemptHistory["previousBudget"] =
        start > 0 ? { endedBy: k.settled } : null;
      // Newest first: a reopen found reading from an earlier evidence's position, once none
      // followed the later evidence, came before that later evidence, so it undid the earlier
      // settlement.
      for (const evidence of unsettled.reverse()) {
        const undone = await undoneSince(board, channel, taskId, evidence.feedCursor);
        if (undone) {
          start = evidence.index + 1;
          previousBudget = { endedBy: undone };
          break;
        }
      }
      return { ...foldHistory(mine.slice(start)), previousBudget };
    },

    /** The attempt's record in the task thread, written before the attempt runs. */
    attemptRecord(
      binding: Binding<S>,
      run: AttemptRun,
      budget: Budget,
      claim: Pick<ClaimedTask, "epoch" | "until">,
      previousBudget: AttemptHistory["previousBudget"] = null,
    ): string {
      const retry =
        run.attempt > 1 ? ` (retry ${run.attempt - 1} of ${budget.maxAttempts - 1})` : "";
      // A budget's first attempt says what ended the one before it, as recovery established it.
      const after =
        run.attempt === 1 && previousBudget
          ? ` A new execution budget: the previous one ended with ${previousBudget.endedBy}.`
          : "";
      return [
        `${Kind} attempt ${binding.attemptId}${retry} started for ${target(binding)} (claim epoch ${claim.epoch}, lease until ${claim.until}). Execution budget until ${budget.deadlineAt}.${after}`,
        "",
        fenced(k.attempt, {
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
    },

    /** An Eve session of the attempt, recorded as soon as it starts so recovery can find it. */
    sessionRecord(attemptId: string, sessionId: string): string {
      return [
        `${Kind} attempt ${attemptId} started Eve session ${sessionId}.`,
        "",
        fenced(k.session, { attemptId, sessionId }),
      ].join("\n");
    },

    /**
     * An interrupted attempt continued under a new claim of the same task and snapshot,
     * reattaching to its recorded sessions rather than working again. Not a new attempt: no retry
     * is spent.
     */
    resumeRecord(
      binding: Binding<S>,
      run: AttemptRun,
      claim: Pick<ClaimedTask, "epoch" | "until">,
      resumedAt = new Date().toISOString(),
    ): string {
      return withRecord(
        [
          `${Kind} attempt ${binding.attemptId} resumed for ${target(binding)} under claim epoch ${claim.epoch} (lease until ${claim.until}), continuing Eve session(s) ${run.sessions.join(", ")}.`,
        ],
        k.resumed,
        {
          attemptId: binding.attemptId,
          resumedAt,
          sessions: run.sessions,
          claimEpoch: claim.epoch,
          leaseUntil: claim.until,
        },
      );
    },

    /**
     * The machine-readable part of a stored result's summary: which attempt and claim stored it,
     * under which lease, and the digest of its bytes. Recovery needs it to tell a result stored by
     * a valid owner from a stale one's.
     */
    storedResultRecord(
      attemptId: string,
      sha256: string,
      claim: { epoch: number; until: string },
    ): string {
      return fenced(k.stored, {
        attemptId,
        sha256,
        claimEpoch: claim.epoch,
        leaseUntil: claim.until,
      });
    },

    /**
     * Proof that the claim which stored a result still held the task after the result landed: it
     * renewed successfully afterwards. Board ends a claim for good (release, hold, cancel,
     * failure, expiry, another owner), so a result stored after its claim ended never gets one.
     */
    confirmedResultRecord(
      attemptId: string,
      message: string,
      claim: { epoch: number; until: string },
    ): string {
      return [
        `${Kind} ${result} ${message} of attempt ${attemptId} was stored under claim epoch ${claim.epoch}, which still held the task afterwards (lease until ${claim.until}).`,
        "",
        fenced(k.confirmed, {
          attemptId,
          message,
          claimEpoch: claim.epoch,
          leaseUntil: claim.until,
        }),
      ].join("\n");
    },

    /**
     * Provenance of a result accepted on recovery: stored by an earlier claim of the task that
     * never completed it, validated and accepted by this claim without repeating the work.
     */
    reconciledRecord(stored: StoredResult, claim: Pick<ClaimedTask, "epoch">): string {
      return [
        `Accepting ${kind} ${result} ${stored.message} of attempt ${stored.attemptId} on recovery: it was stored under claim epoch ${stored.claimEpoch} before that lease ended, but the task was never completed. Validated against this task and snapshot under claim epoch ${claim.epoch}; the ${kind} is not repeated.`,
        "",
        fenced(k.reconciled, {
          attemptId: stored.attemptId,
          [result]: {
            message: stored.message,
            attachment: stored.attachment,
            sha256: stored.sha256,
          },
          storedAt: stored.storedAt,
          storedUnderEpoch: stored.claimEpoch,
          storedLeaseUntil: stored.leaseUntil,
          claimEpoch: claim.epoch,
        }),
      ].join("\n");
    },

    /** Why recovery will never accept a stored result; later recoveries skip it. */
    rejectedResultRecord(stored: StoredResult, why: string): string {
      return [
        `${Kind} ${result} ${stored.message} of attempt ${stored.attemptId} is not accepted: ${why}. It stays in the thread as history only.`,
        "",
        fenced(k.rejected, {
          attemptId: stored.attemptId,
          message: stored.message,
          reason: why,
        }),
      ].join("\n");
    },

    /**
     * The task went back to ready because the model endpoint could not serve the model. Written
     * once the budget has started, so the time until the task is worked again does not spend it.
     */
    releasedRecord(cause: string, releasedAt: string): string {
      return withRecord(
        [
          `${Kind} task released at ${releasedAt}: ${cause}. Any ${names.worker} may take it; the execution budget does not run while it waits.`,
        ],
        k.released,
        { releasedAt, cause },
      );
    },

    /** How an attempt ended, when it ends without an accepted result. */
    attemptEnd(run: AttemptRun, next: string): string {
      return withRecord(
        [
          `${Kind} attempt ${run.attemptId} ended (${run.outcome}): ${run.cause ?? "no cause recorded"}. ${next}`,
        ],
        k.ended,
        {
          attemptId: run.attemptId,
          outcome: run.outcome,
          cause: run.cause,
          sessions: run.sessions,
        },
      );
    },

    /**
     * The evidence a task keeps when execution could not finish: the verdict is INCOMPLETE,
     * nothing was worked to a conclusion, and no result is accepted. Distinct from a completed
     * task whose result reports a failure.
     */
    incompleteEvidence(
      subject: S,
      reason: string,
      cause: string,
      budget: Budget,
      attempts: AttemptRun[],
      feedCursor: string,
    ): string {
      return withRecord(
        [
          `${Kind} of ${target(subject)} could not finish: ${reason}`,
          "",
          `Verdict: INCOMPLETE. The ${names.subject} was not ${names.worked} to a conclusion and no ${result} is accepted.`,
          "",
          "Attempts:",
          ...attemptLines(attempts),
        ],
        k.incomplete,
        {
          ...subject,
          verdict: "INCOMPLETE",
          cause,
          reason,
          budgetStartedAt: budget.budgetStartedAt,
          deadlineAt: budget.deadlineAt,
          attempts,
          feedCursor,
        },
      );
    },

    /**
     * The end of an execution budget: written only after Board failed or held the task under this
     * claim, so a budget never resets on evidence a refused settlement left behind. When it is
     * missing (the process died or Board refused every write after settling), recovery ends the
     * budget at the evidence once Board's feed shows a person reopened or unblocked the task.
     */
    settledRecord(
      outcome: "failed" | "blocked",
      attemptId: string,
      claim: { epoch: number },
    ): string {
      return [
        `${Kind} task settled as ${outcome} under claim epoch ${claim.epoch}; reopening or unblocking it starts a new execution budget.`,
        "",
        fenced(k.settled, { outcome, attemptId, claimEpoch: claim.epoch }),
      ].join("\n");
    },

    /** The question a person must answer before the work can go on, with the attempts' evidence. */
    blockedEvidence(
      binding: Binding<S>,
      question: string,
      attempts: AttemptRun[],
      feedCursor: string,
    ): string {
      return withRecord(
        [
          `${Kind} of ${target(binding)} needs a person: ${question}`,
          "",
          `The ${names.worker} does not guess this. Answer in this thread and unblock the task to ${kind} again.`,
          "",
          "Attempts:",
          ...attemptLines(attempts),
        ],
        k.blocked,
        { ...binding, question, attempts, feedCursor },
      );
    },
  };
}

export type TaskRecords<S extends Subject> = ReturnType<typeof taskRecords<S>>;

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
