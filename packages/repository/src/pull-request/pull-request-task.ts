import type { TaskType } from "@access-guild/agent-worker/task-type";
import { type TaskBinding, taskBinding } from "@access-guild/contracts/report-binding";
import type { GITHUB_PULL_REQUEST } from "@access-guild/contracts/subjects/github-pull-request";
import { type TaskRequestOf, taskRequest } from "@access-guild/contracts/task-request";

export type PullRequestTaskRequest = TaskRequestOf<typeof GITHUB_PULL_REQUEST>;

export type PullRequestSubject = TaskBinding;

export const pullRequestTask = {
  parseRequest: (request): PullRequestTaskRequest => taskRequest.parse(request),
  subject: taskBinding,
  describe: ({ repository, pullRequest }) =>
    `${repository.fullName}#${pullRequest.number} at ${pullRequest.headSha}`,
} satisfies Pick<
  TaskType<PullRequestTaskRequest, PullRequestSubject, unknown, unknown>,
  "parseRequest" | "subject" | "describe"
>;
