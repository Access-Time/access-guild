import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import { type Board, BoardError, type MessageView, type NewTaskOptions } from "@vercel/board";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
  type PullRequestState,
} from "./github-app.ts";
import { dismissObsoleteApprovals } from "./obsolete-approvals.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";
import { requirementReferences } from "./requirements.ts";
import {
  type PullRequestTasks,
  ReviewTasksTruncated,
  reviewTasksOf,
  type SupersessionBoard,
  supersedeObsoleteTasks,
} from "./supersession.ts";

/** Settings read per request, so rotated secrets apply without keeping them in module state. */
export interface BridgeConfig {
  webhookSecret: string;
  appId: string;
  privateKey: string;
  /**
   * Repositories the factory reviews: `owner/name`, or `owner/*` for every repository the App
   * installation on that account reaches. Compared case-insensitively (`repository-policy.ts`).
   */
  allowedRepositories: readonly string[];
  reviewChannel: string;
  githubApiUrl: string;
  /**
   * Bearer secret every scheduled run (reconciliation and publication recovery) must present
   * (`CRON_SECRET`, which Vercel sends to its scheduled invocations). Without it both scheduled
   * routes refuse every run.
   */
  scheduledRunSecret?: string;
  /**
   * Derives the key that signs agents' session tokens (`AGENT_ADMIN_SECRET`): the reviewer
   * presents a session token to get repository access for a review task it holds.
   */
  agentAdminSecret?: string | undefined;
  /**
   * The legacy shared reviewer access key (`REVIEWER_ACCESS_KEY`), accepted as a reviewer while it
   * is set. Without it and `agentAdminSecret` the repository-access route refuses every request.
   */
  reviewerAccessKey?: string | undefined;
  /**
   * The Board actor of the authorized reviewer (`BOARD_REVIEWER_ACTOR`, e.g.
   * `vercel:user:<id>+reviewer`): only a review task this actor completed, naming a report it
   * stored, is published. Without it publication refuses every result.
   */
  reviewerActor?: string | undefined;
}

export class BridgeConfigError extends Error {}

/**
 * The part of a Board handle admission uses: a handle acting as the bridge producer profile,
 * which creates review tasks and supersedes the ones it made for obsolete heads.
 */
export type ReviewTaskBoard = SupersessionBoard &
  Pick<Board, "me"> & {
    tasks: Pick<Board["tasks"], "list" | "cancel"> & {
      create(channel: string, input: NewTaskOptions): Promise<{ task: MessageView }>;
    };
  };

export type Outcome = "admitted" | "superseded" | "ignored" | "rejected" | "failed";

/** What admission decided, as the HTTP status, outcome and details a caller reports. */
export interface Admission {
  status: number;
  outcome: Outcome;
  details: Record<string, unknown>;
}

export class DeadlineExceeded extends Error {}

export function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new DeadlineExceeded("admission deadline exceeded"));
    if (signal.aborted) return expire();
    signal.addEventListener("abort", expire, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
  });
}

/**
 * Board idempotency key for an automatic review of one PR snapshot. The head's first review has
 * no number; each review retry after a failed review adds its number (`:retry-1`, `:retry-2`).
 */
export function automaticRequestId(
  repositoryId: number,
  pr: number,
  headSha: string,
  retry = 0,
): string {
  const key = `github:${repositoryId}:pr:${pr}:head:${headSha}:automatic`;
  return retry === 0 ? key : `${key}:retry-${retry}`;
}

/** Board label holding a review retry's number for its head. */
const RETRY_LABEL = "retry";

/** A review task's retry number for its head; the head's first review is 0. */
function retryOf(task: MessageView): number {
  const retry = Number(task.labels?.[RETRY_LABEL] ?? "0");
  return Number.isSafeInteger(retry) && retry >= 0 ? retry : 0;
}

/**
 * The PR action that asks for a retry: closing and reopening the PR makes a new review task for
 * its head when the head's last review failed. Nothing else retries a failed review.
 */
const RETRY_ACTION = "reopened";

/** A PR the bridge is asked to consider, by a delivery or by reconciliation. */
export interface AdmissionIntake {
  number: number;
  repository: { id: number; full_name: string; html_url: string };
  installationId: number;
  /** Where the request comes from, recorded on the task. */
  source: ReviewRequest["source"];
}

export interface AdmissionContext {
  config: BridgeConfig;
  board: ReviewTaskBoard;
  /** Budget of this admission; GitHub calls are aborted and Board calls abandoned at it. */
  deadline: AbortSignal;
  githubFetch?: typeof fetch;
  /** How the caller's retry happens, appended to retryable failure reasons. */
  retry: string;
}

/**
 * Admission of one PR: applies repository policy and installation access, reads current PR state, admits a review task for the current head to Board under its
 * semantic key and supersedes the PR's tasks for older heads, dismissing the App's approvals of
 * the heads it superseded. Webhook deliveries and
 * reconciliation both admit through it. It reports `admitted` only after Board confirmed the
 * task and the supersession.
 */
export async function admitPullRequest(
  intake: AdmissionIntake,
  context: AdmissionContext,
): Promise<Admission> {
  const { config, board, deadline } = context;
  const result = (status: number, outcome: Outcome, details: Record<string, unknown>) => ({
    status,
    outcome,
    details,
  });
  const repository = intake.repository;
  const allowed = isRepositoryEnabled(config.allowedRepositories, repository.full_name);
  if (!allowed) return result(403, "rejected", { reason: "repository not enabled" });

  const github = new GitHubApp({
    apiUrl: config.githubApiUrl,
    appId: config.appId,
    privateKey: config.privateKey,
    signal: deadline,
    ...(context.githubFetch ? { fetch: context.githubFetch } : {}),
  });
  const githubFailure = (error: unknown, details: Record<string, unknown> = {}): Admission => {
    if (error instanceof GitHubAccessDenied) {
      return result(403, "rejected", {
        reason: "installation lacks access to the pull request",
        ...details,
      });
    }
    if (error instanceof GitHubAppRejected) {
      return result(500, "failed", {
        reason: `bridge misconfigured: ${error.message}`,
        ...details,
      });
    }
    if (error instanceof GitHubUnavailable || deadline.aborted) {
      return result(503, "failed", {
        reason: `GitHub unavailable (${error instanceof Error ? error.message : "deadline"}); ${context.retry}`,
        ...details,
      });
    }
    throw error;
  };
  const boardFailure = (
    error: unknown,
    what: string,
    details: Record<string, unknown> = {},
  ): Admission => {
    const reason = error instanceof DeadlineExceeded ? `${what} in time` : what;
    return result(503, "failed", {
      reason: `${reason}; ${context.retry}`,
      ...details,
      ...(error instanceof BoardError ? { boardError: error.code } : {}),
    });
  };

  let token: string;
  let pr: PullRequestState;
  try {
    token = await github.installationToken(intake.installationId, repository.id);
    pr = await github.pullRequest(token, repository.full_name, intake.number);
  } catch (error) {
    return githubFailure(error);
  }
  if (pr.base.repositoryId !== repository.id) {
    return result(403, "rejected", { reason: "pull request does not target this repository" });
  }
  if (pr.state !== "open") return result(200, "ignored", { reason: "pull request not open" });

  const of = async () => ({
    channel: config.reviewChannel,
    repository: repository.full_name,
    pr: pr.number,
    producerActor: (await board.me()).actor,
  });
  let listed: { of: PullRequestTasks; tasks: MessageView[] };
  try {
    listed = await withinDeadline(
      (async () => {
        const pullRequestTasks = await of();
        return { of: pullRequestTasks, tasks: await reviewTasksOf(board, pullRequestTasks) };
      })(),
      deadline,
    );
  } catch (error) {
    if (error instanceof ReviewTasksTruncated) {
      return result(503, "failed", { reason: error.message });
    }
    return boardFailure(error, "Board did not list the PR's review tasks");
  }

  let admitted: { task: MessageView; requestId: string } | undefined;
  if (!pr.draft) {
    // The head's latest review answers every delivery, except a reopen after it failed.
    const latest = listed.tasks
      .filter((task) => task.labels?.trigger === "automatic" && task.labels?.head === pr.head.sha)
      .sort((a, b) => retryOf(b) - retryOf(a))[0];
    const retryNow =
      latest?.task?.state === "failed" &&
      intake.source.kind === "github-webhook" &&
      intake.source.action === RETRY_ACTION;
    const retry = latest === undefined ? 0 : retryOf(latest) + (retryNow ? 1 : 0);
    const request: ReviewRequest = {
      schema: REVIEW_REQUEST_SCHEMA,
      requestId: automaticRequestId(repository.id, pr.number, pr.head.sha, retry),
      trigger: { kind: "automatic" },
      source: intake.source,
      repository: { id: repository.id, fullName: repository.full_name, url: repository.html_url },
      pullRequest: {
        number: pr.number,
        url: pr.url,
        head: {
          sha: pr.head.sha,
          ref: pr.head.ref,
          repositoryFullName: pr.head.repositoryFullName,
        },
        base: { sha: pr.base.sha, ref: pr.base.ref },
        fromFork: pr.head.repositoryId !== repository.id,
        checkoutRef: `refs/pull/${pr.number}/head`,
      },
      requirements: requirementReferences(pr.body, repository.full_name),
    };

    const labels = {
      kind: "review",
      repository: request.repository.fullName,
      pr: String(request.pullRequest.number),
      head: request.pullRequest.head.sha,
      trigger: request.trigger.kind,
      ...(retry === 0 ? {} : { [RETRY_LABEL]: String(retry) }),
    };
    let text: string;
    try {
      text = formatReviewTaskText(request);
    } catch {
      // Validated at the exchange: never admit a request reviewers could not read.
      return result(500, "failed", { reason: "could not form a valid review request" });
    }
    try {
      const { task } = await withinDeadline(
        board.tasks.create(config.reviewChannel, {
          text,
          labels,
          id: request.requestId,
          noSync: true,
        }),
        deadline,
      );
      admitted = { task, requestId: request.requestId };
    } catch (error) {
      return boardFailure(error, "Board did not confirm the task", {
        requestId: request.requestId,
      });
    }
  }

  // A new head makes the PR's tasks for other heads obsolete, whatever this admission's source.
  let supersession: { head: string | null; superseded: string[] };
  try {
    supersession = await withinDeadline(
      (async () =>
        supersedeObsoleteTasks(
          board,
          listed.of,
          async () => {
            const now = await github.pullRequest(token, repository.full_name, pr.number);
            return now.state === "open" ? now.head.sha : null;
          },
          admitted?.task,
          listed.tasks,
        ))(),
      deadline,
    );
  } catch (error) {
    const admission = admitted
      ? { taskId: admitted.task.id, requestId: admitted.requestId }
      : undefined;
    if (error instanceof ReviewTasksTruncated) {
      return result(503, "failed", { reason: error.message, ...admission });
    }
    if (error instanceof DeadlineExceeded || error instanceof BoardError) {
      return boardFailure(error, "Board did not record superseded work", admission);
    }
    return githubFailure(error, admission);
  }
  const superseded = supersession.superseded;

  // The App's approval of an older head must not outlive it: the new head's review may fail or be
  // withheld and never replace it. Best effort, like the review's own dismissals: the admission
  // stands whatever GitHub answers, and the outcome goes into the delivery's details.
  let approvals: Record<string, unknown> = {};
  if (superseded.length > 0 && supersession.head !== null) {
    try {
      const dismissed = await dismissObsoleteApprovals(
        github,
        {
          installationId: intake.installationId,
          repository: { id: repository.id, fullName: repository.full_name },
          number: pr.number,
          readToken: token,
        },
        supersession.head,
      );
      if (dismissed.length > 0) approvals = { approvalsDismissed: dismissed };
    } catch (error) {
      approvals = {
        approvalDismissal: `failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (!admitted) {
    return result(200, "ignored", {
      reason: "draft deferred until ready",
      superseded,
      ...approvals,
    });
  }
  const { task, requestId } = admitted;
  if (superseded.includes(task.id)) {
    // The head moved while this admission ran; the newer head's own admission covers it.
    return result(200, "superseded", {
      taskId: task.id,
      requestId,
      supersededBy: supersession.head,
      ...approvals,
    });
  }
  if (task.task?.state === "canceled") {
    // A replay finds the original task as it is; Board never reopens a canceled task.
    return result(200, "ignored", {
      reason: "automatic review of this head was canceled earlier; a new push requests another",
      taskId: task.id,
      requestId,
      ...approvals,
    });
  }
  if (task.task?.state === "failed") {
    // Board never reopens a failed task either; only a reopen of the PR retries it.
    return result(200, "ignored", {
      reason: "automatic review of this head failed; close and reopen the pull request to retry",
      taskId: task.id,
      requestId,
      ...approvals,
    });
  }
  return result(202, "admitted", { taskId: task.id, requestId, superseded, ...approvals });
}
