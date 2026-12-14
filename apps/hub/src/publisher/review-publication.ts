import type { StoredReviewReport } from "@access-guild/contracts/review-report";
import {
  GitHubReviewRefused,
  GitHubUnavailable,
  type PullRequestReview,
  type ReviewEvent,
} from "../github/github-app.ts";
import type { FollowUps } from "./follow-ups.ts";
import {
  type Delivered,
  failed,
  type GitHubSession,
  type PublicationTarget,
} from "./publication-target.ts";
import { type RenderedReview, renderReview } from "./review-body.ts";
import { setVerdictReaction } from "./review-reactions.ts";

export function publicationMarker(taskId: string, attemptId: string, reportSha256: string): string {
  return `access-guild:review-publication task=${taskId} attempt=${attemptId} report=${reportSha256}`;
}

type Posted = {
  review: PullRequestReview;
  inline: number;
  summaryOnly: number;
  current: boolean;
};

export async function publishReview(
  report: StoredReviewReport,
  target: PublicationTarget,
  followUps?: FollowUps,
): Promise<Delivered> {
  const { task, log } = target;
  const session = await target.connect();
  const posted = await post(report, target, session, followUps);
  if (!posted.current) {
    log({
      event: "review-reaction",
      outcome: "ignored",
      taskId: task.taskId,
      reason: "a newer review of the App is on the PR",
    });
  } else {
    try {
      const reaction = await setVerdictReaction(session, task.request.subject, report.verdict);
      log({ event: "review-reaction", reaction, outcome: "reacted", taskId: task.taskId });
    } catch (error) {
      log({
        event: "review-reaction",
        outcome: "failed",
        taskId: task.taskId,
        reason: error instanceof Error ? error.message : "unknown error",
      });
    }
  }
  return {
    review: {
      id: posted.review.id,
      url: posted.review.url,
      commitId: posted.review.commitId,
      inlineComments: posted.inline,
      summaryOnlyFindings: posted.summaryOnly,
    },
  };
}

async function post(
  report: StoredReviewReport,
  target: PublicationTarget,
  { github, token }: GitHubSession,
  followUps: FollowUps | undefined,
): Promise<Posted> {
  const { task, marker, log } = target;
  const repository = task.request.subject.repository.fullName;
  const number = task.request.subject.pullRequest.number;
  const head = report.binding.pullRequest.headSha;
  const event: ReviewEvent = report.verdict === "PASS" ? "APPROVE" : "COMMENT";
  const expectedState = event === "APPROVE" ? "APPROVED" : "COMMENTED";
  const bot = await github.botLogin();
  const ownReviews = async () =>
    (await github.pullRequestReviews(token, repository, number)).filter(
      (review) => review.author?.login === bot,
    );
  const listed = await ownReviews();
  const existing = listed.find((review) => review.body.includes(marker));
  const { files, truncated } = await github.pullRequestFiles(token, repository, number);
  const render = (inline: boolean) =>
    renderReview(report, {
      marker,
      taskId: task.taskId,
      files,
      filesTruncated: truncated,
      inline,
      ...(followUps === undefined ? {} : { followUps }),
    });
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
          taskId: task.taskId,
          reviewId: review.id,
        });
      }
    } catch (error) {
      log({
        event: "review-approval-dismissal",
        outcome: "failed",
        taskId: task.taskId,
        reason: error instanceof Error ? error.message : "unknown error",
      });
    }
  };
  if (existing) {
    const current = listed.at(-1)?.id === existing.id;
    if (current) await dismissEarlier(existing);
    const rendered = render(true);
    return {
      review: existing,
      inline: rendered.comments.length,
      summaryOnly: rendered.summaryOnly,
      current,
    };
  }
  target.checkNotSuperseded();
  await target.checkPullRequest({ github, token });
  const submit = async (rendered: RenderedReview): Promise<PullRequestReview> => {
    try {
      return await github.createReview(token, repository, number, {
        event,
        commitId: head,
        body: rendered.body,
        comments: rendered.comments,
      });
    } catch (error) {
      if (error instanceof GitHubUnavailable) {
        const landed = (await ownReviews().catch(() => [])).find((review) =>
          review.body.includes(marker),
        );
        if (landed) return landed;
      }
      throw error;
    }
  };
  let rendered = render(true);
  let review: PullRequestReview;
  try {
    review = await submit(rendered);
  } catch (error) {
    if (!(error instanceof GitHubReviewRefused)) throw error;
    if (rendered.comments.length === 0) throw failed("refused", "GitHub refused the review (422)");
    rendered = render(false);
    review = await submit(rendered).catch((retry: unknown) => {
      if (retry instanceof GitHubReviewRefused) {
        throw failed("refused", "GitHub refused the review twice (422)");
      }
      throw retry;
    });
  }
  const confirmed = await github.pullRequestReview(token, repository, number, review.id);
  if (confirmed.state !== expectedState || confirmed.commitId !== head) {
    throw failed(
      "refused",
      `GitHub reports review ${review.id} as ${confirmed.state} on ${confirmed.commitId}`,
    );
  }
  await dismissEarlier(confirmed);
  return {
    review: confirmed,
    inline: rendered.comments.length,
    summaryOnly: rendered.summaryOnly,
    current: true,
  };
}
