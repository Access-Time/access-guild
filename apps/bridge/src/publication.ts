import { createHash, randomUUID } from "node:crypto";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
  type ReviewResult,
} from "@access-guild/contracts/review-report";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import { type Board, BoardError, type MessageView, type Watcher } from "@vercel/board";
import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubReviewRefused,
  GitHubUnavailable,
  type PullRequestReview,
  type ReviewEvent,
} from "./github-app.ts";
import {
  formatPublicationRecord,
  PUBLICATION_LABEL,
  PUBLICATION_RECORD_SCHEMA,
  type PublicationRecord,
  publicationRecordOf,
} from "./publication-record.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";
import { renderReview, renderWalkthrough, walkthroughMarker } from "./review-body.ts";
import {
  changePullRequestReactions,
  isBridgeReviewTask,
  REVIEW_REACTIONS,
  reactToClaim,
  verdictReaction,
  withdrawClaimReaction,
} from "./review-reactions.ts";

/**
 * The publisher's watcher id, which is also the Board profile it writes publication records as
 * (`<bridge principal>+publisher`). A watcher's own writes never wake it.
 */
export const PUBLISHER_PROFILE = "publisher";

/** The only permission a publication token carries: writing reviews on pull requests. */
const PUBLICATION_PERMISSIONS = { pull_requests: "write" } as const;
/**
 * Cut-off for every GitHub call of one delivery attempt. It must stay well below
 * DEFAULT_IN_FLIGHT_MS: a later run treats an older pending attempt as interrupted and may post
 * the review again.
 */
const DEFAULT_DEADLINE_MS = 30_000;
/**
 * How long a delivery attempt's start record holds off other runs. Every GitHub call of an
 * attempt ends within its deadline and every bridge function within 60 s, so an attempt older
 * than this was interrupted: the next run reconciles GitHub by the marker before it writes.
 */
const DEFAULT_IN_FLIGHT_MS = 120_000;
/**
 * Delivery attempts one completion gets through transient failures before it is `failed`. Board
 * runs a watcher match that throws at most five times, so a sixth attempt would never come.
 */
const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;
const THREAD_PAGE = 100;
const MAX_THREAD_PAGES = 30;

export interface PublicationOptions {
  /** The review channel the watcher follows; the configuration must name the same one. */
  channel: string;
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BridgeConfig;
  /** The bridge producer's actor, the only one whose review tasks are published. */
  producerActor: () => Promise<string>;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  deadlineMs?: number;
  /** Clock that ages unfinished delivery attempts against Board's record times. */
  now?: () => number;
  inFlightMs?: number;
  maxDeliveryAttempts?: number;
}

/** Board's record of one task completion, as its `task.completed` event reports it. */
export interface ReviewCompletion {
  taskId: string;
  epoch: number;
  result: string | null;
  /** The actor whose claim completed the task; null when Board's feed no longer shows it. */
  completedBy: string | null;
}

export type PublicationOutcome =
  | "published"
  | "already-published"
  | "withheld"
  | "failed"
  /** A transient failure, recorded as `pending` with its cause; Board runs the watcher again. */
  | "retrying"
  /** Another run holds the completion's current delivery attempt. */
  | "in-progress"
  | "ignored";

/** A reason publication did not proceed, recorded on the task as `withheld` or `failed`. */
class NotPublished extends Error {
  readonly status: "withheld" | "failed";
  readonly cause: NonNullable<PublicationRecord["cause"]>;

  constructor(
    status: "withheld" | "failed",
    cause: NonNullable<PublicationRecord["cause"]>,
    reason: string,
  ) {
    super(reason);
    this.status = status;
    this.cause = cause;
  }
}

const withheld = (cause: NonNullable<PublicationRecord["cause"]>, reason: string) =>
  new NotPublished("withheld", cause, reason);
const failed = (cause: NonNullable<PublicationRecord["cause"]>, reason: string) =>
  new NotPublished("failed", cause, reason);

/** The reconciliation identity of one accepted result, written into the GitHub review body. */
export function publicationMarker(taskId: string, attemptId: string, reportSha256: string): string {
  return `access-guild:review-publication task=${taskId} attempt=${attemptId} report=${reportSha256}`;
}

/**
 * The hosted Board watcher that publishes accepted review results. Board wakes the bridge
 * deployment when an event in the review channel matches, and the board pulls what matched with
 * the deployment's own credentials, so nothing in the wake-up itself is trusted. A
 * `task.completed` event starts a publication; a task's first `task.claimed` event puts 👀 on its
 * PR, and a `task.failed` event takes it off. Every other event, the publisher's own records
 * included, is ignored. A completion still `retrying` or `in-progress` throws, so Board runs it
 * again after a wait.
 */
export function publicationWatcher(options: PublicationOptions): Watcher {
  return {
    tail: `${options.channel} --label kind=review`,
    run: async ({ event, board }) => {
      if (event.type === "task.claimed") {
        const claimed = event.payload as { id: string; epoch: number };
        await reactToClaim(String(claimed.id), claimed.epoch, { ...options, board });
        return;
      }
      if (event.type === "task.failed") {
        await withdrawClaimReaction(String((event.payload as { id: string }).id), {
          ...options,
          board,
        });
        return;
      }
      if (event.type !== "task.completed") return;
      const payload = event.payload as {
        id: string;
        epoch: number;
        result?: string | null;
        by: { actor: string };
      };
      const taskId = String(payload.id);
      const outcome = await publishCompletedReview(
        {
          taskId,
          epoch: payload.epoch,
          result: payload.result ?? null,
          completedBy: payload.by.actor,
        },
        { ...options, board },
      );
      // Board runs a match that throws again after a wait: the event, not a schedule, retries a
      // transient failure and an attempt another run still holds (it may have been cut off).
      if (outcome === "retrying" || outcome === "in-progress") {
        throw new Error(`publication of task ${taskId} is ${outcome}; Board runs it again`);
      }
    },
  };
}

/**
 * Publishes one completed review task's accepted report to GitHub as a review (APPROVE for a
 * PASS, COMMENT otherwise), replaces the PR's 👀 with the verdict's reaction, and records
 * the outcome on the task, separate from its completion. The task must be a review task the
 * bridge producer made in the review channel, completed by the authorized reviewer with a result
 * naming a report that reviewer stored, bound to exactly this task and snapshot; the PR's head
 * must still be the reviewed one. Anything else is withheld with its reason, or ignored when the
 * task is not the bridge's. No live reviewer claim is needed: the completion is the authority.
 *
 * Board's completion, the GitHub review and Board's publication record are three separate writes, so this
 * is safe to run again at any point: each run is one numbered delivery attempt whose start record
 * is its lock, and it looks for the review the publication's marker names before it writes one.
 * A transient GitHub failure is recorded as `pending` with its cause, and the watcher throws so
 * Board runs it again; it never reruns the review or changes the completed task.
 */
export async function publishCompletedReview(
  completion: ReviewCompletion,
  context: PublicationOptions & { board: Board },
): Promise<PublicationOutcome> {
  const { board, taskId } = { board: context.board, taskId: completion.taskId };
  const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const note = (outcome: PublicationOutcome, details: Record<string, unknown> = {}) => {
    log({ event: "publication", outcome, taskId, ...details });
    return outcome;
  };
  const now = context.now ?? Date.now;

  const [publisher, producer, { message: root }] = await Promise.all([
    board.me(),
    context.producerActor(),
    board.thread(taskId, { limit: 1 }),
  ]);
  if (!root.task || !isBridgeReviewTask(root, context.channel, producer)) {
    return note("ignored", { reason: "not a review task this bridge admitted" });
  }
  if (
    root.task.state !== "completed" ||
    root.task.epoch !== completion.epoch ||
    root.task.result !== completion.result
  ) {
    return note("ignored", { reason: `task is ${root.task.state}, not this completion` });
  }

  const replies = await threadReplies(board, taskId);
  const history = deliveryHistory(replies, publisher.actor, completion.epoch);
  const settle = async (status: PublicationRecord["status"]) => {
    if (root.labels[PUBLICATION_LABEL] !== status) {
      await board.label(taskId, { set: { [PUBLICATION_LABEL]: status } });
    }
  };
  if (history.published) {
    // A publication record whose label write was interrupted still settles the task's status.
    await settle("published");
    return note("already-published", { reviewId: history.published.review?.id });
  }
  const latest = history.attempts.at(-1);
  if (latest?.final) {
    await settle(latest.final.status);
    return note("ignored", { reason: `already ${latest.final.status}` });
  }
  if (
    latest &&
    !latest.final &&
    !latest.unavailable &&
    now() - latest.startedAt < (context.inFlightMs ?? DEFAULT_IN_FLIGHT_MS)
  ) {
    return note("in-progress", { attempt: latest.attempt });
  }

  const delivery = {
    attempt: (latest?.attempt ?? 0) + 1,
    by: "watcher" as const,
    run: randomUUID(),
  };
  const recordId = (suffix: string) =>
    `publication:${taskId}:e${completion.epoch}:a${delivery.attempt}:${suffix}`;
  let known: Partial<PublicationRecord> = {};
  const record = async (
    status: PublicationRecord["status"],
    summary: string,
    extra: Partial<PublicationRecord> = {},
    suffix: string = status,
  ) => {
    const entry: PublicationRecord = {
      schema: PUBLICATION_RECORD_SCHEMA,
      status,
      taskId,
      completionEpoch: completion.epoch,
      delivery,
      ...known,
      ...extra,
      at: new Date(now()).toISOString(),
    };
    await board.reply(taskId, {
      text: formatPublicationRecord(entry, summary),
      noSync: true,
      id: recordId(suffix),
    });
    await board.label(taskId, { set: { [PUBLICATION_LABEL]: status } });
  };

  // The attempt's start record is its lock: its id is the attempt's, so of runs racing for the
  // same attempt one writes it and the others find another run's record under that id.
  const started = formatPublicationRecord(
    {
      schema: PUBLICATION_RECORD_SCHEMA,
      status: "pending",
      taskId,
      completionEpoch: completion.epoch,
      delivery,
      at: new Date(now()).toISOString(),
    },
    `Delivering the accepted review report to GitHub (attempt ${delivery.attempt}, ${delivery.by}).`,
  );
  if (!(await holdsAttempt(board, taskId, recordId("pending"), started, delivery.run))) {
    return note("in-progress", { attempt: delivery.attempt });
  }
  // No GitHub call of this attempt starts after its deadline, which runs from the attempt's start
  // record: a later run that finds the record older than the in-flight time can trust that.
  const deadline = AbortSignal.timeout(context.deadlineMs ?? DEFAULT_DEADLINE_MS);
  await board.label(taskId, { set: { [PUBLICATION_LABEL]: "pending" } });

  try {
    let config: BridgeConfig;
    try {
      config = context.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        throw failed("config", `bridge misconfigured: ${error.message}`);
      }
      throw error;
    }
    if (config.reviewChannel !== context.channel) {
      throw failed(
        "config",
        "bridge misconfigured: BOARD_REVIEW_CHANNEL differs from the watcher's channel",
      );
    }
    if (!config.reviewerActor) {
      throw failed("config", "bridge misconfigured: BOARD_REVIEWER_ACTOR is not set");
    }
    const accepted = await acceptedReport(completion, root, replies, config, board);
    known = {
      attemptId: accepted.report.binding.attemptId,
      requestId: accepted.request.requestId,
      reportSha256: accepted.result.report.sha256,
      marker: publicationMarker(
        taskId,
        accepted.report.binding.attemptId,
        accepted.result.report.sha256,
      ),
      repository: accepted.request.repository.fullName,
      pullRequest: accepted.request.pullRequest.number,
      reviewedHead: accepted.report.binding.pullRequest.headSha,
    };
    const published = await deliver(
      accepted,
      root,
      known.marker as string,
      config,
      deadline,
      context,
    );
    // 👀 and any earlier verdict give way to this verdict's reaction; a failure leaves the
    // published review as it is. A recovered review a newer one replaced keeps the newer one's.
    const reaction = verdictReaction(accepted.report.verdict);
    if (!published.current) {
      log({
        event: "review-reaction",
        reaction,
        outcome: "ignored",
        taskId,
        reason: "a newer review of the App is on the PR",
      });
    } else {
      try {
        await changePullRequestReactions(
          accepted.request,
          { remove: REVIEW_REACTIONS, add: reaction },
          config,
          context,
        );
        log({ event: "review-reaction", reaction, outcome: "reacted", taskId });
      } catch (error) {
        log({
          event: "review-reaction",
          reaction,
          outcome: "failed",
          taskId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await record(
      "published",
      `Published to GitHub as ${published.review.state === "APPROVED" ? "an APPROVE" : "a COMMENT"} review on ${known.reviewedHead}: ${published.review.url}${published.recovered ? " (an earlier attempt's review, found by its marker)" : ""}`,
      {
        review: {
          id: published.review.id,
          url: published.review.url,
          commitId: published.review.commitId,
          inlineComments: published.inline,
          summaryOnlyFindings: published.summaryOnly,
        },
      },
    );
    return note("published", { reviewId: published.review.id, recovered: published.recovered });
  } catch (error) {
    if (error instanceof GitHubUnavailable) {
      const limit = context.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
      if (delivery.attempt >= limit) {
        const reason = `${error.message}; gave up after ${delivery.attempt} delivery attempts`;
        await record("failed", `GitHub delivery failed: ${reason}`, {
          cause: "unavailable",
          reason,
        });
        return note("failed", { cause: "unavailable", reason });
      }
      const reason = `${error.message}; Board runs the watcher again (attempt ${delivery.attempt} of ${limit})`;
      await record(
        "pending",
        `GitHub delivery is pending: ${reason}`,
        { cause: "unavailable", reason },
        "unavailable",
      );
      return note("retrying", { cause: "unavailable", reason });
    }
    if (!(error instanceof NotPublished)) throw error;
    const summary =
      error.status === "withheld"
        ? `Not published to GitHub: ${error.message}`
        : `GitHub delivery failed: ${error.message}`;
    await record(error.status, summary, { cause: error.cause, reason: error.message });
    return note(error.status, { cause: error.cause, reason: error.message });
  }
}

interface DeliveryAttempt {
  attempt: number;
  /** When Board took the attempt's first record, by Board's clock. */
  startedAt: number;
  /** Its transient failure, which a later attempt retries. */
  unavailable?: PublicationRecord;
  /** How it ended: `published`, `withheld` or `failed`. */
  final?: PublicationRecord;
}

/** One completion's delivery attempts from the publisher's own records, oldest first. */
function deliveryHistory(
  replies: readonly MessageView[],
  publisher: string,
  epoch: number,
): { published?: PublicationRecord; attempts: DeliveryAttempt[] } {
  const attempts = new Map<number, DeliveryAttempt>();
  let published: PublicationRecord | undefined;
  for (const reply of replies) {
    if (reply.by.actor !== publisher) continue;
    const entry = publicationRecordOf(reply);
    if (!entry || entry.completionEpoch !== epoch) continue;
    if (entry.status === "published") published ??= entry;
    const number = entry.delivery?.attempt ?? 1;
    const attempt = attempts.get(number) ?? {
      attempt: number,
      startedAt: Date.parse(reply.createdAt),
    };
    if (entry.status === "pending" && entry.cause === "unavailable") attempt.unavailable = entry;
    else if (entry.status !== "pending") attempt.final = entry;
    attempts.set(number, attempt);
  }
  return {
    ...(published ? { published } : {}),
    attempts: [...attempts.values()].sort((a, b) => a.attempt - b.attempt),
  };
}

/**
 * Writes a delivery attempt's start record and answers whether this run holds the attempt. A
 * board refuses a different write under a taken id (`duplicate_id`), or answers the record
 * already there, which names another run.
 */
async function holdsAttempt(
  board: Board,
  taskId: string,
  id: string,
  text: string,
  run: string,
): Promise<boolean> {
  try {
    const written = await board.reply(taskId, { text, noSync: true, id });
    return publicationRecordOf(written)?.delivery?.run === run;
  } catch (error) {
    if (error instanceof BoardError && error.code === "duplicate_id") return false;
    throw error;
  }
}

/** Every reply of the task's thread, oldest first, reading on from the root by the last reply. */
async function threadReplies(board: Board, taskId: string): Promise<MessageView[]> {
  const replies: MessageView[] = [];
  // Board answers the replies after a message of the thread; without one, the newest.
  let after = taskId;
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const read = await board.thread(taskId, { limit: THREAD_PAGE, after });
    replies.push(...read.replies);
    const last = read.replies.at(-1)?.id;
    if (read.replies.length < THREAD_PAGE || !last || last === after) break;
    after = last;
  }
  return replies;
}

interface AcceptedReport {
  request: ReviewRequest;
  result: ReviewResult;
  report: ReviewReport;
}

/**
 * The report the completion accepted, read from Board alone, or why it is no authority to
 * publish: the completing actor, the task's review request, the result naming a reply the
 * reviewer wrote in this thread, the attachment's bytes against the recorded digest, the shared
 * contract, and the report's binding to this task, attempt and snapshot.
 */
async function acceptedReport(
  completion: ReviewCompletion,
  root: MessageView,
  replies: readonly MessageView[],
  config: BridgeConfig,
  board: Board,
): Promise<AcceptedReport> {
  if (completion.completedBy === null) {
    throw withheld(
      "authority",
      "Board's feed no longer shows who completed the task (it keeps 30 days)",
    );
  }
  if (completion.completedBy !== config.reviewerActor) {
    throw withheld(
      "authority",
      `completed by ${completion.completedBy}, not the authorized reviewer`,
    );
  }
  let request: ReviewRequest;
  try {
    request = parseReviewTaskText(root.text);
  } catch {
    throw withheld("authority", "the task carries no valid review request");
  }
  const enabled = isRepositoryEnabled(config.allowedRepositories, request.repository.fullName);
  if (!enabled) {
    throw withheld("authority", `${request.repository.fullName} is not an enabled repository`);
  }
  let result: ReviewResult;
  try {
    result = parseReviewResult(completion.result ?? "");
  } catch {
    throw withheld("report", "the completion result names no accepted review report");
  }
  const reply = replies.find((message) => message.id === result.report.message);
  if (!reply || reply.by.actor !== config.reviewerActor) {
    throw withheld("authority", "the named report is not a reply the reviewer wrote in this task");
  }
  if (!reply.attachments?.some((file) => file.id === result.report.attachment)) {
    throw withheld("report", "the named reply does not carry the named report attachment");
  }
  const download = await board.download(result.report.attachment);
  if (!download.ok) {
    throw withheld("report", `the report attachment could not be read (${download.status})`);
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== result.report.sha256) {
    throw withheld("report", "the report attachment does not match its recorded digest");
  }
  let report: ReviewReport;
  try {
    report = parseReviewReport(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw withheld("report", "the report attachment does not satisfy the review report contract");
  }
  const { binding } = report;
  const bound =
    binding.taskId === completion.taskId &&
    binding.attemptId === result.attemptId &&
    report.verdict === result.verdict &&
    binding.requestId === request.requestId &&
    binding.repository.id === request.repository.id &&
    binding.repository.fullName === request.repository.fullName &&
    binding.pullRequest.number === request.pullRequest.number &&
    binding.pullRequest.headSha === request.pullRequest.head.sha &&
    binding.pullRequest.baseSha === request.pullRequest.base.sha &&
    root.labels.head === request.pullRequest.head.sha;
  if (!bound) {
    throw withheld("authority", "the report is bound to another task, attempt or PR snapshot");
  }
  return { request, result, report };
}

/**
 * Finds a review this publication already made by its marker, which an earlier attempt may have
 * written before it could record it, whatever the PR's head is now, and answers it without a
 * walkthrough and without touching newer reviews. Otherwise checks the task
 * was not superseded and the PR is still open at the reviewed head, and submits one review:
 * an approval for a PASS, a comment otherwise. Answers the review as GitHub confirms it on a read of its own: a write's answer alone
 * is no proof the review exists.
 */
async function deliver(
  accepted: AcceptedReport,
  root: MessageView,
  marker: string,
  config: BridgeConfig,
  deadline: AbortSignal,
  context: PublicationOptions,
): Promise<{
  review: PullRequestReview;
  inline: number;
  summaryOnly: number;
  recovered: boolean;
  /** Whether the review is still the App's latest on the PR, so its reaction may show. */
  current: boolean;
}> {
  const { request, report } = accepted;
  const repository = request.repository.fullName;
  const number = request.pullRequest.number;
  const head = report.binding.pullRequest.headSha;
  const event: ReviewEvent = report.verdict === "PASS" ? "APPROVE" : "COMMENT";
  const expectedState = event === "APPROVE" ? "APPROVED" : "COMMENTED";
  const github = new GitHubApp({
    apiUrl: config.githubApiUrl,
    appId: config.appId,
    privateKey: config.privateKey,
    signal: deadline,
    ...(context.githubFetch ? { fetch: context.githubFetch } : {}),
  });
  try {
    const installation = await github.repositoryInstallationGrant(repository);
    if (installation.permissions.pull_requests !== "write") {
      throw failed(
        "permission",
        "the App installation lacks Pull requests: Read and write, needed to publish reviews",
      );
    }
    const token = await github.installationToken(
      installation.id,
      request.repository.id,
      PUBLICATION_PERMISSIONS,
    );
    const bot = await github.botLogin();
    const ownReviews = async () =>
      (await github.pullRequestReviews(token, repository, number)).filter(
        (review) => review.author?.login === bot,
      );
    const ours = async () => (await ownReviews()).find((review) => review.body.includes(marker));
    const listed = await ownReviews();
    const existing = listed.find((review) => review.body.includes(marker));
    const { files, truncated } = await github.pullRequestFiles(token, repository, number);
    // The PR's one walkthrough comment goes before the review, updated for each new head. It is a
    // courtesy like the reactions: a failure is logged and the review still goes out.
    const explain = async () => {
      if (!report.walkthrough) return;
      const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
      const marker = walkthroughMarker(repository, number);
      const body = renderWalkthrough(report.walkthrough, report, marker);
      try {
        const found = await github.findOwnIssueComment(token, repository, number, bot, marker);
        const comment = found
          ? await github.updateIssueComment(token, repository, found.id, body)
          : await github.createIssueComment(token, repository, number, body);
        log({
          event: "review-walkthrough",
          outcome: found ? "updated" : "posted",
          taskId: report.binding.taskId,
          url: comment.url,
        });
      } catch (error) {
        log({
          event: "review-walkthrough",
          outcome: "failed",
          taskId: report.binding.taskId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    };
    // A submitted review cannot change, so the App's earlier approvals are dismissed once a newer
    // review is out: the PR then shows only the latest verdict as an approval. Only approvals
    // GitHub lists before `latest` are earlier; a newer one is never touched. Best effort, like
    // the reactions; a person's approval is never touched.
    const dismissEarlier = async (latest: PullRequestReview) => {
      const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
      try {
        const own = await ownReviews();
        const position = own.findIndex((review) => review.id === latest.id);
        const earlier = (position === -1 ? own : own.slice(0, position)).filter(
          (review) => review.state === "APPROVED" && review.id !== latest.id,
        );
        for (const review of earlier) {
          await github.dismissReview(
            token,
            repository,
            number,
            review.id,
            `Superseded by the review of \`${head.slice(0, 7)}\`: ${latest.url}`,
          );
          log({
            event: "review-approval-dismissal",
            outcome: "dismissed",
            taskId: report.binding.taskId,
            reviewId: review.id,
          });
        }
      } catch (error) {
        log({
          event: "review-approval-dismissal",
          outcome: "failed",
          taskId: report.binding.taskId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const render = (inline: boolean) =>
      renderReview(report, {
        marker,
        taskId: report.binding.taskId,
        files,
        filesTruncated: truncated,
        inline,
      });
    if (existing) {
      // An earlier attempt made this review and could not record it. Only the record is missing:
      // the walkthrough went out before the review. A newer review of the App may stand since
      // (a later head, or a later task at this head), so nothing else on the PR changes unless
      // this review is still the App's latest.
      const current = listed.at(-1)?.id === existing.id;
      if (current) await dismissEarlier(existing);
      const rendered = render(true);
      return {
        review: existing,
        inline: rendered.comments.length,
        summaryOnly: rendered.summaryOnly,
        recovered: true,
        current,
      };
    }
    const superseded = root.labels[SUPERSEDED_BY_LABEL];
    if (superseded !== undefined) {
      throw withheld("stale", `the task was superseded by head ${superseded}`);
    }
    const pr = await github.pullRequest(token, repository, number);
    if (pr.base.repositoryId !== request.repository.id) {
      throw withheld("authority", "the pull request no longer targets the reviewed repository");
    }
    if (pr.state !== "open") throw withheld("stale", "the pull request is no longer open");
    if (pr.head.sha !== head) {
      throw withheld("stale", `the PR head moved to ${pr.head.sha}; the review covers ${head}`);
    }
    await explain();
    let rendered = render(true);
    let review: PullRequestReview;
    try {
      review = await submit(github, token, repository, number, head, rendered);
    } catch (error) {
      if (!(error instanceof GitHubReviewRefused)) throw error;
      if (rendered.comments.length === 0) {
        throw failed("github", "GitHub refused the review (422)");
      }
      // GitHub would not place a comment: keep every finding in the summary rather than
      // attach it to another line.
      rendered = render(false);
      review = await submit(github, token, repository, number, head, rendered).catch(
        (retry: unknown) => {
          if (retry instanceof GitHubReviewRefused) {
            throw failed("github", "GitHub refused the review (422)");
          }
          throw retry;
        },
      );
    }
    const confirmed = await github.pullRequestReview(token, repository, number, review.id);
    if (confirmed.state !== expectedState || confirmed.commitId !== head) {
      throw failed(
        "github",
        `GitHub reports review ${review.id} as ${confirmed.state} on ${confirmed.commitId}`,
      );
    }
    await dismissEarlier(confirmed);
    return {
      review: confirmed,
      inline: rendered.comments.length,
      summaryOnly: rendered.summaryOnly,
      recovered: false,
      current: true,
    };

    async function submit(
      app: GitHubApp,
      key: string,
      name: string,
      pull: number,
      commitId: string,
      body: ReturnType<typeof render>,
    ): Promise<PullRequestReview> {
      try {
        return await app.createReview(key, name, pull, {
          event,
          commitId,
          body: body.body,
          comments: body.comments,
        });
      } catch (error) {
        // An unanswered write may have landed: look for it before the retry posts again.
        if (error instanceof GitHubUnavailable) {
          const landed = await ours().catch(() => undefined);
          if (landed) return landed;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof NotPublished) throw error;
    if (error instanceof GitHubAccessDenied) {
      throw failed(
        "permission",
        "the App installation cannot reach the pull request (not installed, not selected or too few permissions)",
      );
    }
    if (error instanceof GitHubAppRejected) {
      throw failed("config", `bridge misconfigured: ${error.message}`);
    }
    throw error;
  }
}
