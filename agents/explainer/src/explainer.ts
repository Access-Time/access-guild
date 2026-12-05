import { defineAgentWorker } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { ReviewRequest } from "@access-guild/contracts";
import { EXPLAIN_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  formatWalkthroughResult,
  parseWalkthroughReport,
  WALKTHROUGH_REPORT_SCHEMA,
  WALKTHROUGH_RESULT_SCHEMA,
  type WalkthroughReport,
  walkthrough,
} from "@access-guild/contracts/walkthrough-report";
import {
  changedFileLines,
  descriptionLines,
  requirementSourceLine,
} from "@access-guild/repository/pull-request-brief";
import { pullRequestTask } from "@access-guild/repository/pull-request-task";
import {
  type PullRequestFacts,
  pullRequestWorkspace,
} from "@access-guild/repository/pull-request-workspace";
import { walkthroughIssues, walkthroughResult } from "./walkthrough-checks.ts";

const SUMMARY_MAX = 9_000;

export const explainWorkspace = pullRequestWorkspace({
  setting: "EXPLAIN_WORKSPACE_DIR",
  dir: "/var/lib/explainer/repos",
});

export const explainer = defineAgentWorker({
  role: "explainer",
  task: {
    ...pullRequestTask,
    kind: EXPLAIN_TASK_KIND,
    names: {
      worker: "explainer",
      result: "walkthrough",
      subject: "change",
      worked: "explained",
      snapshot: "PR snapshot",
    },
    deadline: { setting: "EXPLAIN_DEADLINE_MINUTES", minutes: 10 },
  },
  workspace: explainWorkspace,
  brief: explainBrief,
  output: walkthrough,
  check: (_walkthrough, { facts, reads }) => walkthroughIssues(reads, facts),
  result: walkthroughResult,
  contract: {
    bind: (fields, binding) =>
      parseWalkthroughReport({ schema: WALKTHROUGH_REPORT_SCHEMA, binding, ...fields }),
    parse: parseWalkthroughReport,
    summary: walkthroughSummary,
    completion: (report, stored) =>
      formatWalkthroughResult({
        schema: WALKTHROUGH_RESULT_SCHEMA,
        attemptId: report.binding.attemptId,
        report: stored,
      }),
  },
});

function walkthroughSummary(report: WalkthroughReport): string {
  const { binding } = report;
  const lines = [
    `Walkthrough for ${binding.repository.fullName}#${binding.pullRequest.number} at ${binding.pullRequest.headSha} (${binding.attemptId}).`,
    "",
    report.walkthrough.changed,
  ];
  if (report.sessions.length > 0) lines.push("", `Eve sessions: ${report.sessions.join(", ")}`);
  lines.push("", "The full walkthrough is attached as explain-walkthrough.json.");
  const text = lines.join("\n");
  return text.length > SUMMARY_MAX
    ? `${text.slice(0, SUMMARY_MAX - 100)}\n…(see the attached walkthrough)`
    : text;
}

function explainBrief(facts: PullRequestFacts, input: AttemptInput<ReviewRequest>): string {
  const { snapshot, changed, requirements } = facts;
  const { pullRequest, repository } = input.request;
  return [
    `Explain attempt ${input.attemptId}: ${repository.fullName} pull request #${pullRequest.number}.`,
    `Head commit ${snapshot.headSha}; target branch ${snapshot.baseRef} at ${snapshot.baseSha}; merge base ${snapshot.mergeBase}.`,
    "",
    ...changedFileLines(changed),
    "",
    "Read the whole diff of every material file before you explain the change.",
    "",
    requirements.sources.length > 0
      ? `Requirement sources (read_requirement_source):\n${requirements.sources.map(requirementSourceLine).join("\n")}`
      : "No requirement source is linked.",
    ...descriptionLines(requirements),
  ].join("\n");
}
