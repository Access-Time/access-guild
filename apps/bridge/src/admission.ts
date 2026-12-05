import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import {
  EXPLAIN_TASK_KIND,
  type PULL_REQUEST_TASK_KINDS,
  REVIEW_TASK_KIND,
} from "@access-guild/contracts/pull-request-task";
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
  PullRequestTasksTruncated,
  pullRequestTasksOf,
  type SupersessionBoard,
  supersedeObsoleteTasks,
} from "./supersession.ts";

export interface BridgeConfig {
  webhookSecret: string;
  appId: string;
  privateKey: string;
  allowedRepositories: readonly string[];
  boardChannel: string;
  githubApiUrl: string;
  agentAdminSecret?: string | undefined;
  reviewerActor?: string | undefined;
  explainerActor?: string | undefined;
}

export class BridgeConfigError extends Error {}

export type ReviewTaskBoard = SupersessionBoard &
  Pick<Board, "me"> & {
    tasks: Pick<Board["tasks"], "list" | "cancel"> & {
      create(channel: string, input: NewTaskOptions): Promise<{ task: MessageView }>;
    };
  };

export type Outcome = "admitted" | "superseded" | "ignored" | "rejected" | "failed";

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

export type PullRequestTaskKind = (typeof PULL_REQUEST_TASK_KINDS)[number];

export function automaticRequestId(
  repositoryId: number,
  pr: number,
  headSha: string,
  retry = 0,
  kind: PullRequestTaskKind = REVIEW_TASK_KIND,
): string {
  const automatic = `github:${repositoryId}:pr:${pr}:head:${headSha}:automatic`;
  const key = kind === REVIEW_TASK_KIND ? automatic : `${automatic}:${kind}`;
  return retry === 0 ? key : `${key}:retry-${retry}`;
}

const RETRY_LABEL = "retry";

function retryOf(task: MessageView): number {
  const retry = Number(task.labels?.[RETRY_LABEL] ?? "0");
  return Number.isSafeInteger(retry) && retry >= 0 ? retry : 0;
}

const RETRY_ACTION = "reopened";

export interface AdmissionIntake {
  number: number;
  repository: { id: number; full_name: string; html_url: string };
  installationId: number;
  source: ReviewRequest["source"];
}

export interface AdmissionContext {
  config: BridgeConfig;
  board: ReviewTaskBoard;
  deadline: AbortSignal;
  githubFetch?: typeof fetch;
  retry: string;
}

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
    channel: config.boardChannel,
    repository: repository.full_name,
    pr: pr.number,
    producerActor: (await board.me()).actor,
  });
  let listed: { of: PullRequestTasks; tasks: MessageView[] };
  try {
    listed = await withinDeadline(
      (async () => {
        const pullRequestTasks = await of();
        return { of: pullRequestTasks, tasks: await pullRequestTasksOf(board, pullRequestTasks) };
      })(),
      deadline,
    );
  } catch (error) {
    if (error instanceof PullRequestTasksTruncated) {
      return result(503, "failed", { reason: error.message });
    }
    return boardFailure(error, "Board did not list the PR's review and explain tasks");
  }

  const retryOfKind = (kind: PullRequestTaskKind) => {
    const latest = listed.tasks
      .filter(
        (task) =>
          task.labels?.kind === kind &&
          task.labels?.trigger === "automatic" &&
          task.labels?.head === pr.head.sha,
      )
      .sort((a, b) => retryOf(b) - retryOf(a))[0];
    const retryNow =
      latest?.task?.state === "failed" &&
      intake.source.kind === "github-webhook" &&
      intake.source.action === RETRY_ACTION;
    return latest === undefined ? 0 : retryOf(latest) + (retryNow ? 1 : 0);
  };

  let admitted: { task: MessageView; requestId: string } | undefined;
  let explained:
    | { task: MessageView; requestId: string }
    | { requestId: string; failure: Admission }
    | undefined;
  if (!pr.draft) {
    const retry = retryOfKind(REVIEW_TASK_KIND);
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

    const explainRetry = retryOfKind(EXPLAIN_TASK_KIND);
    const explainRequest: ReviewRequest = {
      ...request,
      requestId: automaticRequestId(
        repository.id,
        pr.number,
        pr.head.sha,
        explainRetry,
        EXPLAIN_TASK_KIND,
      ),
    };
    const labelsOf = (kind: PullRequestTaskKind, kindRetry: number) => ({
      kind,
      repository: request.repository.fullName,
      pr: String(request.pullRequest.number),
      head: request.pullRequest.head.sha,
      trigger: request.trigger.kind,
      ...(kindRetry === 0 ? {} : { [RETRY_LABEL]: String(kindRetry) }),
    });
    let text: string;
    let explainText: string;
    try {
      text = formatReviewTaskText(request);
      explainText = formatReviewTaskText(explainRequest);
    } catch {
      return result(500, "failed", { reason: "could not form a valid review request" });
    }
    const create = (kindText: string, labels: Record<string, string>, id: string) =>
      withinDeadline(
        board.tasks.create(config.boardChannel, { text: kindText, labels, id, noSync: true }),
        deadline,
      );
    try {
      const { task } = await create(text, labelsOf(REVIEW_TASK_KIND, retry), request.requestId);
      admitted = { task, requestId: request.requestId };
    } catch (error) {
      return boardFailure(error, "Board did not confirm the task", {
        requestId: request.requestId,
      });
    }
    try {
      const { task } = await create(
        explainText,
        labelsOf(EXPLAIN_TASK_KIND, explainRetry),
        explainRequest.requestId,
      );
      explained = { task, requestId: explainRequest.requestId };
    } catch (error) {
      explained = {
        requestId: explainRequest.requestId,
        failure: boardFailure(error, "Board did not confirm the explain task", {
          taskId: admitted.task.id,
          requestId: admitted.requestId,
          explainRequestId: explainRequest.requestId,
        }),
      };
    }
  }
  const created = [
    admitted?.task,
    explained && "task" in explained ? explained.task : undefined,
  ].filter((task): task is MessageView => task !== undefined);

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
          created,
          listed.tasks,
        ))(),
      deadline,
    );
  } catch (error) {
    const admission = admitted
      ? { taskId: admitted.task.id, requestId: admitted.requestId }
      : undefined;
    if (error instanceof PullRequestTasksTruncated) {
      return result(503, "failed", { reason: error.message, ...admission });
    }
    if (error instanceof DeadlineExceeded || error instanceof BoardError) {
      return boardFailure(error, "Board did not record superseded work", admission);
    }
    return githubFailure(error, admission);
  }
  const superseded = supersession.superseded;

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
  const explain =
    explained && "task" in explained
      ? { explainTaskId: explained.task.id, explainRequestId: explained.requestId }
      : {};
  if (superseded.includes(task.id)) {
    return result(200, "superseded", {
      taskId: task.id,
      requestId,
      supersededBy: supersession.head,
      ...explain,
      ...approvals,
    });
  }
  if (explained && "failure" in explained) {
    const { failure } = explained;
    return { ...failure, details: { ...failure.details, superseded, ...approvals } };
  }
  if (task.task?.state === "canceled") {
    return result(200, "ignored", {
      reason: "automatic review of this head was canceled earlier; a new push requests another",
      taskId: task.id,
      requestId,
      ...explain,
      ...approvals,
    });
  }
  if (task.task?.state === "failed") {
    return result(200, "ignored", {
      reason: "automatic review of this head failed; close and reopen the pull request to retry",
      taskId: task.id,
      requestId,
      ...explain,
      ...approvals,
    });
  }
  return result(202, "admitted", {
    taskId: task.id,
    requestId,
    ...explain,
    superseded,
    ...approvals,
  });
}
