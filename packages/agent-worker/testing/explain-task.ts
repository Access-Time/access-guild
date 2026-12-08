import { type TaskBinding, taskBinding } from "@access-guild/contracts/report-binding";
import { type TaskRequest, taskRequest } from "@access-guild/contracts/task-request";
import {
  parseWalkthroughReport,
  WALKTHROUGH_REPORT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import type { AttemptInput, RunAttempt } from "../src/board/attempt.ts";
import type { TaskType } from "../src/board/task-type.ts";

export type ExplainSubject = TaskBinding;

export interface ExplainOutput {
  text: string;
  sessions?: string[];
}

export type ExplainTaskType = TaskType<
  TaskRequest,
  ExplainSubject,
  ExplainOutput,
  WalkthroughReport
>;

export function explainTaskType(): ExplainTaskType {
  return {
    kind: "explain",
    names: { worker: "explainer", result: "walkthrough", worked: "explained" },
    parseRequest: (request) => taskRequest.parse(request),
    subject: taskBinding,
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

export const explained: RunAttempt<TaskRequest, ExplainOutput> = async ({
  request,
  recordSession,
}) => {
  recordSession("ses_1");
  return { text: `explained #${request.subject.pullRequest.number}`, sessions: ["ses_1"] };
};

export function recordingAnalysis(
  answer: (input: AttemptInput<TaskRequest>) => Promise<ExplainOutput> = explained,
) {
  const calls: AttemptInput<TaskRequest>[] = [];
  const analysis: RunAttempt<TaskRequest, ExplainOutput> = async (input) => {
    calls.push(input);
    return answer(input);
  };
  return { analysis, calls };
}
