import { type ReviewRequest, reviewRequest } from "@access-guild/contracts";
import type { ReportBinding } from "@access-guild/contracts/report-binding";
import {
  parseWalkthroughReport,
  WALKTHROUGH_REPORT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import type { AttemptInput, RunAttempt } from "../src/board/attempt.ts";
import type { TaskType } from "../src/board/task-type.ts";

export type ExplainSubject = Omit<ReportBinding, "attemptId">;

export interface ExplainOutput {
  text: string;
  sessions?: string[];
}

export type ExplainTaskType = TaskType<
  ReviewRequest,
  ExplainSubject,
  ExplainOutput,
  WalkthroughReport
>;

export function explainTaskType(): ExplainTaskType {
  return {
    kind: "explain",
    names: { worker: "explainer", result: "walkthrough", worked: "explained" },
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
    describe: ({ repository, pullRequest }) => `${repository.fullName}#${pullRequest.number}`,
    bind: (output, binding) =>
      parseWalkthroughReport({
        schema: WALKTHROUGH_REPORT_SCHEMA,
        binding,
        walkthrough: { changed: output.text, works: output.text },
        externalEvidence: [],
        sessions: output.sessions ?? [],
      }),
    outcome: () => "explained",
    completion: () => ({ kind: "explain" }),
  };
}

export const explained: RunAttempt<ReviewRequest, ExplainOutput> = async ({
  request,
  recordSession,
}) => {
  recordSession("ses_1");
  return { text: `explained #${request.pullRequest.number}`, sessions: ["ses_1"] };
};

export function recordingAnalysis(
  answer: (input: AttemptInput<ReviewRequest>) => Promise<ExplainOutput> = explained,
) {
  const calls: AttemptInput<ReviewRequest>[] = [];
  const analysis: RunAttempt<ReviewRequest, ExplainOutput> = async (input) => {
    calls.push(input);
    return answer(input);
  };
  return { analysis, calls };
}
