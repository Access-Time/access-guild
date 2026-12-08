import { z } from "zod";
import type { GITHUB_PULL_REQUEST } from "./subjects/github-pull-request.ts";
import type { TaskRequestOf } from "./task-request.ts";

const commitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/, "full commit SHA");
const positiveId = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);

export const externalEvidence = z
  .object({ kind: z.literal("ci"), source: text(500), summary: text(4000) })
  .strict();

export const reportBinding = z
  .object({
    taskId: text(100),
    attemptId: text(128),
    requestId: text(200),
    repository: z.object({ id: positiveId, fullName: text(200) }).strict(),
    pullRequest: z.object({ number: positiveId, headSha: commitSha, baseSha: commitSha }).strict(),
  })
  .strict();

export type ReportBinding = z.infer<typeof reportBinding>;

export type TaskBinding = Omit<ReportBinding, "attemptId">;

export function taskBinding(
  taskId: string,
  { requestId, subject }: TaskRequestOf<typeof GITHUB_PULL_REQUEST>,
): TaskBinding {
  const { repository, pullRequest } = subject;
  return {
    taskId,
    requestId,
    repository: { id: repository.id, fullName: repository.fullName },
    pullRequest: {
      number: pullRequest.number,
      headSha: pullRequest.head.sha,
      baseSha: pullRequest.base.sha,
    },
  };
}

export function sameBinding(left: ReportBinding, right: ReportBinding): boolean {
  return (
    left.taskId === right.taskId &&
    left.attemptId === right.attemptId &&
    left.requestId === right.requestId &&
    left.repository.id === right.repository.id &&
    left.repository.fullName === right.repository.fullName &&
    left.pullRequest.number === right.pullRequest.number &&
    left.pullRequest.headSha === right.pullRequest.headSha &&
    left.pullRequest.baseSha === right.pullRequest.baseSha
  );
}
