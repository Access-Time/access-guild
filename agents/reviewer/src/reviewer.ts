import { agentContextWindowTokens } from "@access-guild/agent-runtime/model-api";
import { defineAgentWorker } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { CompletionSummary, PreviousReview } from "@access-guild/agent-worker/board-client";
import {
  type EarlierFinding,
  parseReviewReport,
  REVIEW_REPORT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import type { TaskTrigger } from "@access-guild/contracts/task-request";
import { type ProjectRule, projectRules } from "@access-guild/repository/project-rules";
import { changedFileLines, requirementLines } from "@access-guild/repository/pull-request-brief";
import type { PullRequestTaskRequest } from "@access-guild/repository/pull-request-task";
import { pullRequestTask } from "@access-guild/repository/pull-request-task";
import { pullRequestWorkspace } from "@access-guild/repository/pull-request-workspace";
import {
  agentReport,
  type ReviewFacts,
  type ReviewReportFields,
  reportIssues,
  reportResult,
} from "./report-checks.ts";

export const reviewWorkspace = pullRequestWorkspace({
  setting: "REVIEW_WORKSPACE_DIR",
  dir: "/var/lib/reviewer/repos",
  facts: async (facts, { input, board }): Promise<ReviewFacts> => {
    const previous = board
      ? await board.previousReview({ taskId: input.taskId, epoch: input.epoch })
      : null;
    return {
      ...facts,
      rules: await projectRules(facts.snapshot, facts.changed),
      ...(previous ? { previous, earlierIds: previous.findings.map((finding) => finding.id) } : {}),
    };
  },
});

export const reviewer = defineAgentWorker({
  role: "reviewer",
  task: {
    ...pullRequestTask,
    names: { worker: "reviewer", result: "report", worked: "reviewed" },
    deadline: { setting: "REVIEW_DEADLINE_MINUTES", minutes: 20 },
  },
  workspace: reviewWorkspace,
  brief: reviewBrief,
  output: agentReport,
  check: (report, { facts, reads }) => reportIssues(report, reads, facts),
  result: reportResult,
  unavailable: (reason, { request }) =>
    unreviewable(
      request,
      reason,
      `The pinned snapshot of ${subjectName(request)} could not be obtained, so the change was not reviewed.`,
    ),
  refuse: (facts, { request }) => {
    const reason = tooLargeToReview(facts, agentContextWindowTokens("reviewer"));
    if (!reason) return undefined;
    return unreviewable(
      request,
      reason,
      `${subjectName(request)} is too large for one review, so the change was not reviewed.`,
    );
  },
  contract: {
    bind: (fields, binding) =>
      parseReviewReport({ schema: REVIEW_REPORT_SCHEMA, binding, ...fields }),
    outcome: (report) => report.verdict,
    completion: reviewCompletion,
  },
});

function reviewCompletion(report: ReviewReport): CompletionSummary {
  const counts = new Map<string, number>();
  for (const { severity } of report.findings) {
    counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return {
    kind: "review",
    verdict: report.verdict,
    confidence: report.confidence.score,
    findings: Array.from(counts, ([severity, count]) => ({ severity, count })),
  };
}

/**
 * In a full review, one `standards` session reads every changed file in full, next to its
 * instructions, the project rules, the explorer's map and the diffs. Code takes about 3.5 bytes
 * per token, and Eve compacts at 90% of the window, so about 60% of the window is left for the
 * changed files: 2 bytes for each token of the window.
 */
const REVIEW_BYTES_PER_WINDOW_TOKEN = 2;

export function tooLargeToReview(facts: ReviewFacts, windowTokens: number): string | undefined {
  const budget = windowTokens * REVIEW_BYTES_PER_WINDOW_TOKEN;
  const bytes = facts.changed
    .filter((file) => file.readability === "material")
    .reduce((sum, file) => sum + (file.bytes ?? 0), 0);
  if (bytes <= budget) return undefined;
  return `The changed files that need review hold ${kilobytes(bytes)}, more than the ${kilobytes(budget)} one review can read in full (REVIEWER_CONTEXT_WINDOW_TOKENS ${windowTokens}). Split the pull request into smaller ones.`;
}

const kilobytes = (bytes: number) => `${Math.ceil(bytes / 1000)} KB`;

const subjectName = (request: PullRequestTaskRequest) =>
  `${request.subject.repository.fullName}#${request.subject.pullRequest.number}`;

function unreviewable(
  request: PullRequestTaskRequest,
  reason: string,
  explanation: string,
): ReviewReportFields {
  return {
    verdict: "INCOMPLETE",
    confidence: {
      score: 1,
      rationale: "No code was inspected, so nothing shows that the change is safe to merge.",
    },
    explanation,
    coverage: {
      standards: "not-performed",
      spec: request.subject.spec === undefined ? "unavailable" : "not-performed",
    },
    findings: [],
    limitations: [reason.slice(0, 1000)],
    sessions: [],
  };
}

const describeRule = (rule: ProjectRule) =>
  `- ${JSON.stringify(rule.path)} (${rule.kind}${rule.required ? ", required reading" : ""}${rule.at === "head" ? ", added by this PR" : ""}${rule.changedByPr ? `, changed by this PR: ${rule.changedByPr}` : ""}${rule.status ? `, status ${rule.status}` : ""})`;

function reviewBrief(
  facts: ReviewFacts,
  { request, attemptId }: AttemptInput<PullRequestTaskRequest>,
): string {
  const { snapshot, changed, rules, requirements } = facts;
  const { pullRequest, repository } = request.subject;
  return [
    `Review attempt ${attemptId}: ${repository.fullName} pull request #${pullRequest.number}.`,
    `Head commit ${snapshot.headSha}; target branch ${snapshot.baseRef} at ${snapshot.baseSha}; merge base ${snapshot.mergeBase}.`,
    "",
    ...changedFileLines(changed),
    "",
    rules.length > 0
      ? `Governing project rules (the target branch is the baseline):\n${rules.map(describeRule).join("\n")}`
      : "The repository has no agent guide, coding standards, glossary or ADRs: review against engineering correctness and say so.",
    "",
    snapshot.ci
      ? `Existing CI results are available as external evidence (read_ci_evidence): ${snapshot.ci.summary}.`
      : `Existing CI results are not available: ${snapshot.ciUnavailable ?? "none could be read"}.`,
    "",
    ...requirementLines(requirements),
    ...(requirements.spec === undefined ? [noSpecLine(request.trigger)] : []),
    ...(facts.previous ? ["", ...previousReviewLines(facts.previous)] : []),
  ].join("\n");
}

function noSpecLine(trigger: TaskTrigger): string {
  return trigger.kind === "manual"
    ? `${trigger.sender}, a person with write access, confirmed a review without a spec with a task command: this is a general review, not a spec review.`
    : "This is a general review, not a spec review.";
}

const describeLocation = ({ location }: EarlierFinding) => {
  if (!location) return "with no location";
  const { path, line, endLine } = location;
  if (line === undefined) return `at ${path}`;
  return endLine !== undefined && endLine !== line
    ? `at ${path} lines ${line}-${endLine}`
    : `at ${path} line ${line}`;
};

const describeEarlierFinding = (finding: EarlierFinding) =>
  `- ${finding.id} (${finding.severity}, ${finding.axis}) ${describeLocation(finding)}: ${JSON.stringify(finding.title)}. ${JSON.stringify(finding.detail)}`;

function previousReviewLines({ headSha, findings }: PreviousReview): string[] {
  return [
    `Previous review at head ${headSha}. That head is information only: judge each earlier finding against this snapshot, even if the head is gone after a force push.`,
    "Give each earlier finding exactly one follow-up: carry it as a finding with earlier set to its id while it is still there, fully or partly; list it in resolved when the change fixed it; list it in withdrawn when you now find it wrong or no longer relevant. Never report an earlier finding again as a new finding.",
    `Earlier findings:\n${findings.map(describeEarlierFinding).join("\n")}`,
  ];
}
