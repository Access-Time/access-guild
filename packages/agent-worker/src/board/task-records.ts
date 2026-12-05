import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import type { Binding, Snapshot, Subject, TaskType } from "./task-type.ts";

export type AttemptOutcome =
  | "interrupted"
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
  attempt: number;
  startedAt: string;
  outcome: AttemptOutcome;
  cause: string | null;
  sessions: string[];
  snapshot: Snapshot | null;
}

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

export interface AttemptHistory {
  startedAt: number | null;
  attempts: AttemptRun[];
  released: { from: number; to: number | null }[];
  results: StoredResult[];
  previousBudget: { endedBy: BudgetEnd } | null;
}

export type BudgetEnd = string;

export interface StoredResult {
  attemptId: string;
  message: string;
  attachment: string;
  sha256: string;
  storedAt: string;
  claimEpoch: number;
  leaseUntil: string;
  confirmed: boolean;
}

export interface Budget {
  budgetStartedAt: string;
  deadlineAt: string;
  maxAttempts: number;
}

const PAGE = 200;
const FEED_PAGES = 100;
const MESSAGE_MAX = 9_000;
const RECORD_MAX = 7_000;
const FREE_TEXT = new Set(["cause", "reason", "question"]);

const text = (value: unknown) => (typeof value === "string" ? value : null);

const fenced = (kind: string, data: unknown) =>
  [`\`\`\`${kind}`, JSON.stringify(data, null, 2), "```"].join("\n");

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

export type RecordWords<S extends Subject> = Pick<
  TaskType<unknown, S, unknown, unknown>,
  "kind" | "names" | "describe" | "snapshot"
>;

export function taskRecords<S extends Subject>(type: RecordWords<S>) {
  const { kind, names } = type;
  const Kind = kind.charAt(0).toUpperCase() + kind.slice(1);
  const result = names.result;
  const k = {
    attempt: `${kind}-attempt`,
    ended: `${kind}-attempt-ended`,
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
  const RECORD = new RegExp(
    `(?:^|\\n)\`\`\`(${[
      k.attempt,
      k.ended,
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
    } catch {}
    return [];
  }

  const target = (subject: S) => type.describe(subject);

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
      if (page.events.length === 0 && (!page.cursor || page.cursor === after)) return null;
      after = page.cursor;
    }
    return null;
  }

  function foldHistory(replies: MessageView[]): Omit<AttemptHistory, "previousBudget"> {
    const history: Omit<AttemptHistory, "previousBudget"> = {
      startedAt: null,
      attempts: [],
      released: [],
      results: [],
    };
    const budgetStarts = new Map<string, number>();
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
    settledKind: k.settled,

    async readAttemptHistory(
      board: Board,
      channel: string,
      taskId: string,
      actor: string,
    ): Promise<AttemptHistory> {
      const replies: MessageView[] = [];
      for (let after = taskId; ; ) {
        const page = await board.thread(taskId, { limit: PAGE, after });
        replies.push(...page.replies);
        const last = page.replies.at(-1)?.id;
        if (page.replies.length < PAGE || !last || last === after) break;
        after = last;
      }
      const mine = replies.filter((reply) => reply.by.actor === actor);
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

    attemptRecord(
      binding: Binding<S>,
      run: AttemptRun,
      budget: Budget,
      claim: Pick<ClaimedTask, "epoch" | "until">,
      previousBudget: AttemptHistory["previousBudget"] = null,
    ): string {
      const retry =
        run.attempt > 1 ? ` (retry ${run.attempt - 1} of ${budget.maxAttempts - 1})` : "";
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

    sessionRecord(attemptId: string, sessionId: string): string {
      return [
        `${Kind} attempt ${attemptId} started Eve session ${sessionId}.`,
        "",
        fenced(k.session, { attemptId, sessionId }),
      ].join("\n");
    },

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

    releasedRecord(cause: string, releasedAt: string): string {
      return withRecord(
        [
          `${Kind} task released at ${releasedAt}: ${cause}. Any ${names.worker} may take it; the execution budget does not run while it waits.`,
        ],
        k.released,
        { releasedAt, cause },
      );
    },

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
