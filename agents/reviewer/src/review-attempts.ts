import type { ReviewReport } from "@access-guild/contracts/review-report";
import type { Board, ClaimedTask, MessageView } from "@vercel/board";

/** What a review attempt is bound to: task, attempt, request, repository and PR snapshot. */
export type Binding = ReviewReport["binding"];

/**
 * How an attempt ended. `interrupted`: no end was recorded (its process stopped, crashed or lost
 * the claim). `transient`: analysis failed in a way a fresh attempt may not repeat. `deadline`:
 * the execution budget ran out during it. `auth`/`config`: the operator must act. `needs-input`:
 * a person must decide. `completed`: its report was accepted.
 */
export type AttemptOutcome =
  | "interrupted"
  | "transient"
  | "deadline"
  | "auth"
  | "config"
  | "needs-input"
  | "completed";

export interface AttemptRun {
  attemptId: string;
  /** 1 for the budget's first attempt; each later one is a retry. */
  attempt: number;
  startedAt: string;
  outcome: AttemptOutcome;
  cause: string | null;
  /** Eve sessions the attempt started, as far as they were recorded. */
  sessions: string[];
}

/**
 * A review task's attempts within its current execution budget: those since the reviewer last
 * settled it unfinished (failed or held for a person). The budget runs from the first one's
 * start, so a restarted or replacement process continues the same budget and retry count instead
 * of resetting them. A person reopening or unblocking the task starts a new execution budget.
 */
export interface AttemptHistory {
  /** Epoch milliseconds of the budget's first attempt, or null before any. */
  startedAt: number | null;
  attempts: AttemptRun[];
}

const BLOCK =
  /```(review-attempt|review-attempt-ended|review-incomplete|review-blocked)\n([\s\S]*?)\n```/g;
const PAGE = 200;

function blocks(text: string): { kind: string; data: Record<string, unknown> }[] {
  const found: { kind: string; data: Record<string, unknown> }[] = [];
  for (const [, kind, body] of text.matchAll(BLOCK)) {
    try {
      const data = JSON.parse(body ?? "") as unknown;
      if (data && typeof data === "object")
        found.push({ kind: kind as string, data: data as never });
    } catch {
      // Not a record this reviewer wrote: ignored.
    }
  }
  return found;
}

const text = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * Reads the task's current attempt history from the records `actor` wrote in its thread. Only the claiming
 * actor's own replies count: anyone may reply in the thread, and a forged record must not move a
 * budget or retry count.
 */
export async function readAttemptHistory(
  board: Board,
  taskId: string,
  actor: string,
): Promise<AttemptHistory> {
  const replies: MessageView[] = [];
  for (let after: string | undefined; ; ) {
    const page = await board.thread(taskId, { limit: PAGE, ...(after ? { after } : {}) });
    replies.push(...page.replies);
    if (page.replies.length < PAGE) break;
    after = page.cursor;
  }
  let history: AttemptHistory = { startedAt: null, attempts: [] };
  for (const reply of replies) {
    if (reply.by.actor !== actor) continue;
    for (const { kind, data } of blocks(reply.text)) {
      if (kind === "review-incomplete" || kind === "review-blocked") {
        history = { startedAt: null, attempts: [] };
      } else if (kind === "review-attempt") {
        const attemptId = text(data.attemptId);
        const startedAt = text(data.startedAt);
        if (!attemptId || !startedAt) continue;
        history.startedAt ??= Date.parse(text(data.budgetStartedAt) ?? startedAt);
        history.attempts.push({
          attemptId,
          attempt: history.attempts.length + 1,
          startedAt,
          outcome: "interrupted",
          cause: null,
          sessions: [],
        });
      } else {
        const run = history.attempts.find((attempt) => attempt.attemptId === data.attemptId);
        if (!run) continue;
        run.outcome = (text(data.outcome) as AttemptOutcome | null) ?? run.outcome;
        run.cause = text(data.cause);
        run.sessions = Array.isArray(data.sessions) ? data.sessions.filter((s) => !!text(s)) : [];
      }
    }
  }
  return history;
}

const fenced = (kind: string, data: unknown) =>
  ["```" + kind, JSON.stringify(data, null, 2), "```"].join("\n");

const target = ({ repository, pullRequest }: Pick<Binding, "repository" | "pullRequest">) =>
  `${repository.fullName}#${pullRequest.number} at ${pullRequest.headSha}`;

/** Board messages hold 10,000 characters; records stay well inside. */
const bounded = (value: string, max = 9_000) =>
  value.length > max ? `${value.slice(0, max - 20)}\n…(truncated)` : value;

export interface Budget {
  budgetStartedAt: string;
  deadlineAt: string;
  maxAttempts: number;
}

/** The attempt's record in the task thread, written before analysis starts. */
export function attemptRecord(
  binding: Binding,
  run: AttemptRun,
  budget: Budget,
  claim: ClaimedTask,
): string {
  const retry = run.attempt > 1 ? ` (retry ${run.attempt - 1} of ${budget.maxAttempts - 1})` : "";
  return [
    `Review attempt ${binding.attemptId}${retry} started for ${target(binding)} (claim epoch ${claim.epoch}, lease until ${claim.until}). Execution budget until ${budget.deadlineAt}.`,
    "",
    fenced("review-attempt", {
      ...binding,
      attempt: run.attempt,
      startedAt: run.startedAt,
      budgetStartedAt: budget.budgetStartedAt,
      deadlineAt: budget.deadlineAt,
      claimEpoch: claim.epoch,
      leaseUntil: claim.until,
    }),
  ].join("\n");
}

/** How an attempt ended, when it ends without an accepted report. */
export function attemptEnd(run: AttemptRun, next: string): string {
  return bounded(
    [
      `Review attempt ${run.attemptId} ended (${run.outcome}): ${run.cause ?? "no cause recorded"}. ${next}`,
      "",
      fenced("review-attempt-ended", {
        attemptId: run.attemptId,
        outcome: run.outcome,
        cause: run.cause,
        sessions: run.sessions,
      }),
    ].join("\n"),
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
): string {
  return bounded(
    [
      `Review of ${target(binding)} could not finish: ${reason}`,
      "",
      "Verdict: INCOMPLETE. The change was not reviewed to a conclusion and no report is accepted.",
      "",
      "Attempts:",
      ...attemptLines(attempts),
      "",
      fenced("review-incomplete", {
        ...binding,
        verdict: "INCOMPLETE",
        cause,
        reason,
        budgetStartedAt: budget.budgetStartedAt,
        deadlineAt: budget.deadlineAt,
        attempts,
      }),
    ].join("\n"),
  );
}

/** The question a person must answer before the review can go on, with the attempt's evidence. */
export function blockedEvidence(
  binding: Binding,
  question: string,
  attempts: AttemptRun[],
): string {
  return bounded(
    [
      `Review of ${target(binding)} needs a person: ${question}`,
      "",
      "The reviewer does not guess this. Answer in this thread and unblock the task to review again.",
      "",
      "Attempts:",
      ...attemptLines(attempts),
      "",
      fenced("review-blocked", { ...binding, question, attempts }),
    ].join("\n"),
  );
}
