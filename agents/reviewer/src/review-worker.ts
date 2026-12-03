import { MODEL_KEY_FIX, ModelCheckRefused } from "@access-guild/agent-runtime/model-endpoint";
import {
  AttemptError,
  type AttemptErrorKind,
  type AttemptInput,
  type BoardWorker,
  type BoardWorkerOptions,
  type RunAttempt,
  startBoardWorker,
  type TaskType,
} from "@access-guild/board-worker";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import {
  formatReviewResult,
  parseReviewReport,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";

export {
  AttemptStopped,
  type Consideration,
  ModelCallFailed,
} from "@access-guild/board-worker";

/** What review analysis gets: a verified review request, under a claim the runtime holds. */
export type ReviewAnalysisInput = AttemptInput<ReviewRequest>;

/** The report analysis produces; the runtime binds it to the task, attempt and snapshot. */
export type ReviewAnalysisResult = Omit<ReviewReport, "schema" | "binding">;

/**
 * The analysis seam: review reasoning over one pinned PR snapshot. It never touches Board; the
 * Board worker around it claims, renews, bounds, validates, stores and completes. Anything it
 * throws is a transient failure that a fresh attempt may retry, except a {@link ReviewAnalysisError}.
 */
export type ReviewAnalysis = RunAttempt<ReviewRequest, ReviewAnalysisResult>;

export type ReviewAnalysisErrorKind = AttemptErrorKind;

/**
 * A review outcome no retry can fix. `auth`/`config`: the reviewer itself cannot work (a
 * credential, a setting, the bridge rejecting its key): the task fails and the worker stops
 * claiming until the operator applies `fix` and restarts it. `access-refused`: this task's
 * repository was refused (not enabled, App not installed or lacking Contents read, task not
 * bridge-admitted): the task fails with the reason and other work goes on. `needs-input`: a person
 * must answer the message's question before the review can go on; an unavailable optional
 * specification is not one, it makes a general review.
 */
export class ReviewAnalysisError extends AttemptError {
  constructor(kind: ReviewAnalysisErrorKind, message: string, fix?: string) {
    super(kind, message, fix ?? (kind === "auth" ? MODEL_KEY_FIX : "`pnpm factory bootstrap`"));
    this.name = "ReviewAnalysisError";
  }
}

/** What a review attempt is bound to, without the attempt: task, request and PR snapshot. */
type ReviewSubject = Omit<ReviewReport["binding"], "attemptId">;

const text = (value: unknown) => (typeof value === "string" ? value : null);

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

/**
 * Review tasks as the Board worker sees them. Its words are on the wire: `kind=review` tasks,
 * `review-…` records, `review-report.json` attachments and the review result the bridge
 * publishes, all read by the bridge and by recovery of tasks already on Board.
 */
export const reviewTaskType: TaskType<
  ReviewRequest,
  ReviewSubject,
  ReviewAnalysisResult,
  ReviewReport
> = {
  kind: "review",
  names: {
    worker: "reviewer",
    result: "report",
    subject: "change",
    worked: "reviewed",
    snapshot: "PR snapshot",
  },
  parseRequest: parseReviewTaskText,
  subject: (taskId, request) => ({
    taskId,
    requestId: request.requestId,
    repository: { id: request.repository.id, fullName: request.repository.fullName },
    pullRequest: {
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    },
  }),
  describe: ({ repository, pullRequest }) =>
    `${repository.fullName}#${pullRequest.number} at ${pullRequest.headSha}`,
  /** The request and its pinned commits, read from a subject or a record that spread one. */
  snapshot: (data) => {
    const pullRequest = (data.pullRequest ?? {}) as Record<string, unknown>;
    const requestId = text(data.requestId);
    const headSha = text(pullRequest.headSha);
    const baseSha = text(pullRequest.baseSha);
    return requestId && headSha && baseSha ? { requestId, headSha, baseSha } : null;
  },
  bind: (result, binding) =>
    parseReviewReport({ schema: REVIEW_REPORT_SCHEMA, binding, ...result }),
  parseResult: parseReviewReport,
  bindingOf: (report) => report.binding,
  summary: reportSummary,
  outcome: (report) => report.verdict,
  completion: (report, stored) =>
    formatReviewResult({
      schema: REVIEW_RESULT_SCHEMA,
      attemptId: report.binding.attemptId,
      verdict: report.verdict,
      report: stored,
    }),
};

export interface ReviewWorkerOptions
  extends Omit<
    BoardWorkerOptions<ReviewRequest, ReviewSubject, ReviewAnalysisResult, ReviewReport>,
    "type" | "run" | "checkRefusal" | "boardRefused"
  > {
  analysis: ReviewAnalysis;
  /** How the reviewer proves itself to the bridge, for the fix a refused credential (401) names. */
  credential?: "paired" | "legacy";
}

export type ReviewWorker = BoardWorker;

/**
 * The reviewer's Board worker: the shared Board task lifecycle (`@access-guild/board-worker`)
 * working review tasks in the review channel with review analysis. A model check the endpoint
 * refuses (`ModelCheckRefused`) halts it, as a Board gateway that rejects the reviewer's
 * credential does.
 */
export function startReviewWorker(options: ReviewWorkerOptions): ReviewWorker {
  const { analysis, credential, ...worker } = options;
  return startBoardWorker({
    ...worker,
    type: reviewTaskType,
    run: analysis,
    checkRefusal: (error) => (error instanceof ModelCheckRefused ? error : null),
    boardRefused:
      credential === "paired"
        ? {
            cause: "Board gateway rejected this machine's session token (401)",
            fix: "pair the machine again (`pnpm factory setup` with a new pairing code)",
          }
        : {
            cause:
              "Board gateway rejected the reviewer access key (401): the bridge's REVIEWER_ACCESS_KEY and the reviewer's key differ",
            fix: "run `pnpm factory bridge-access` and store that key as the bridge's REVIEWER_ACCESS_KEY, or pair this machine (`pnpm factory setup`)",
          },
  });
}
