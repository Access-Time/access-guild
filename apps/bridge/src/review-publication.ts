import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
  type ReviewResult,
} from "@access-guild/contracts/review-report";
import {
  type GitHubApp,
  GitHubReviewRefused,
  GitHubUnavailable,
  type PullRequestReview,
  type ReviewEvent,
} from "./github-app.ts";
import {
  type AcceptedResult,
  type Delivered,
  failed,
  type PublicationKind,
  type PublicationTarget,
  publicationKind,
} from "./publication.ts";
import { renderReview } from "./review-body.ts";
import {
  changePullRequestReactions,
  REVIEW_REACTIONS,
  reactToClaim,
  verdictReaction,
  withdrawClaimReaction,
} from "./review-reactions.ts";

export function publicationMarker(taskId: string, attemptId: string, reportSha256: string): string {
  return `access-guild:review-publication task=${taskId} attempt=${attemptId} report=${reportSha256}`;
}

type AcceptedReview = AcceptedResult<ReviewResult, ReviewReport>;

export const reviewPublication: PublicationKind = {
  ...publicationKind({
    taskKind: REVIEW_TASK_KIND,
    agent: {
      role: "reviewer",
      setting: "BOARD_REVIEWER_ACTOR",
      actor: (config) => config.reviewerActor,
    },
    reportName: "review report",
    parseResult: parseReviewResult,
    parseReport: parseReviewReport,
    matchesResult: (report, result) => report.verdict === result.verdict,
    marker: ({ report, result }, taskId) =>
      publicationMarker(taskId, report.binding.attemptId, result.report.sha256),
    deliver: publishReview,
    attempts: { recordPrefix: "publication", locked: true },
    wording: {
      notPublished: "Not published to GitHub",
      delivery: "GitHub delivery",
      publishes: "reviews",
      covers: "the review",
      targetRepository: "the reviewed repository",
    },
  }),
  onClaimed: (taskId, epoch, context) => reactToClaim(taskId, epoch, context),
  onFailed: (taskId, context) => withdrawClaimReaction(taskId, context),
};

async function publishReview(
  accepted: AcceptedReview,
  target: PublicationTarget,
): Promise<Delivered> {
  const { taskId, config, context, log } = target;
  const published = await deliver(accepted, target);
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
  const reviewedHead = accepted.report.binding.pullRequest.headSha;
  return {
    summary: `Published to GitHub as ${published.review.state === "APPROVED" ? "an APPROVE" : "a COMMENT"} review on ${reviewedHead}: ${published.review.url}${published.recovered ? " (an earlier attempt's review, found by its marker)" : ""}`,
    record: {
      review: {
        id: published.review.id,
        url: published.review.url,
        commitId: published.review.commitId,
        inlineComments: published.inline,
        summaryOnlyFindings: published.summaryOnly,
      },
    },
    details: { reviewId: published.review.id, recovered: published.recovered },
  };
}

async function deliver(
  accepted: AcceptedReview,
  target: PublicationTarget,
): Promise<{
  review: PullRequestReview;
  inline: number;
  summaryOnly: number;
  recovered: boolean;
  current: boolean;
}> {
  const { request, report } = accepted;
  const { marker, log } = target;
  const repository = request.repository.fullName;
  const number = request.pullRequest.number;
  const head = report.binding.pullRequest.headSha;
  const event: ReviewEvent = report.verdict === "PASS" ? "APPROVE" : "COMMENT";
  const expectedState = event === "APPROVE" ? "APPROVED" : "COMMENTED";
  const session = await target.connect();
  const { github, token } = session;
  const bot = await github.botLogin();
  const ownReviews = async () =>
    (await github.pullRequestReviews(token, repository, number)).filter(
      (review) => review.author?.login === bot,
    );
  const ours = async () => (await ownReviews()).find((review) => review.body.includes(marker));
  const listed = await ownReviews();
  const existing = listed.find((review) => review.body.includes(marker));
  const { files, truncated } = await github.pullRequestFiles(token, repository, number);
  const dismissEarlier = async (latest: PullRequestReview) => {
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
  target.checkNotSuperseded();
  await target.checkPullRequest(session);
  let rendered = render(true);
  let review: PullRequestReview;
  try {
    review = await submit(github, token, repository, number, head, rendered);
  } catch (error) {
    if (!(error instanceof GitHubReviewRefused)) throw error;
    if (rendered.comments.length === 0) {
      throw failed("github", "GitHub refused the review (422)");
    }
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
      if (error instanceof GitHubUnavailable) {
        const landed = await ours().catch(() => undefined);
        if (landed) return landed;
      }
      throw error;
    }
  }
}
