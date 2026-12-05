import type { TaskType } from "@access-guild/agent-worker/task-type";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import type { ReportBinding } from "@access-guild/contracts/report-binding";
import { z } from "zod";

export type PullRequestSubject = Omit<ReportBinding, "attemptId">;

const pinned = z.string().min(1);

const subjectSnapshot = z.object({
  requestId: pinned,
  pullRequest: z.object({ headSha: pinned, baseSha: pinned }),
});

export const pullRequestTask = {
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
  snapshot: (data) => {
    const parsed = subjectSnapshot.safeParse(data);
    if (!parsed.success) return null;
    const { requestId, pullRequest } = parsed.data;
    return { requestId, headSha: pullRequest.headSha, baseSha: pullRequest.baseSha };
  },
} satisfies Pick<
  TaskType<ReviewRequest, PullRequestSubject, unknown, unknown>,
  "parseRequest" | "subject" | "describe" | "snapshot"
>;
