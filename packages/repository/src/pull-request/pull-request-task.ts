import type { TaskType } from "@access-guild/agent-worker/task-type";
import { type ReviewRequest, reviewRequest } from "@access-guild/contracts";
import type { ReportBinding } from "@access-guild/contracts/report-binding";

export type PullRequestSubject = Omit<ReportBinding, "attemptId">;

export const pullRequestTask = {
  parseRequest: (request) => reviewRequest.parse(request),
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
} satisfies Pick<
  TaskType<ReviewRequest, PullRequestSubject, unknown, unknown>,
  "parseRequest" | "subject" | "describe"
>;
