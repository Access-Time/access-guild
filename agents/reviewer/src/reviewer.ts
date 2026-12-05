import { defineAgentWorker } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { ReviewRequest } from "@access-guild/contracts";
import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  formatReviewResult,
  parseReviewReport,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { type ProjectRule, projectRules } from "@access-guild/repository/project-rules";
import {
  changedFileLines,
  descriptionLines,
  requirementSourceLine,
} from "@access-guild/repository/pull-request-brief";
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
  facts: async (facts): Promise<ReviewFacts> => ({
    ...facts,
    rules: await projectRules(facts.snapshot, facts.changed),
  }),
});

export const reviewer = defineAgentWorker({
  role: "reviewer",
  task: {
    ...pullRequestTask,
    kind: REVIEW_TASK_KIND,
    names: {
      worker: "reviewer",
      result: "report",
      subject: "change",
      worked: "reviewed",
      snapshot: "PR snapshot",
    },
    deadline: { setting: "REVIEW_DEADLINE_MINUTES", minutes: 20 },
  },
  workspace: reviewWorkspace,
  brief: reviewBrief,
  output: agentReport,
  check: (report, { facts, reads }) => reportIssues(report, reads, facts),
  result: reportResult,
  unavailable: (reason, { request }) => unreviewable(request, reason),
  contract: {
    bind: (fields, binding) =>
      parseReviewReport({ schema: REVIEW_REPORT_SCHEMA, binding, ...fields }),
    parse: parseReviewReport,
    summary: reportSummary,
    outcome: (report) => report.verdict,
    completion: (report, stored) =>
      formatReviewResult({
        schema: REVIEW_RESULT_SCHEMA,
        attemptId: report.binding.attemptId,
        verdict: report.verdict,
        report: stored,
      }),
  },
});

function reportSummary(report: ReviewReport): string {
  const { binding, coverage } = report;
  const blocking = report.findings.filter((finding) => finding.severity === "blocking").length;
  const lines = [
    `Review report for ${binding.repository.fullName}#${binding.pullRequest.number} at ${binding.pullRequest.headSha} (${binding.attemptId}).`,
    "",
    `Verdict: ${report.verdict}. Confidence ${report.confidence.score}/5: ${report.confidence.rationale}`,
    `Coverage: standards ${coverage.standards}, spec ${coverage.spec}. Findings: ${report.findings.length} (${blocking} blocking).`,
    "",
    report.explanation,
  ];
  if (report.limitations.length > 0) {
    lines.push("", "Limitations:", ...report.limitations.map((limit) => `- ${limit}`));
  }
  if (report.sessions.length > 0) lines.push("", `Eve sessions: ${report.sessions.join(", ")}`);
  lines.push("", "The full structured report is attached as review-report.json.");
  const text = lines.join("\n");
  return text.length > 9_000 ? `${text.slice(0, 8_900)}\n…(see the attached report)` : text;
}

function unreviewable(request: ReviewRequest, reason: string): ReviewReportFields {
  return {
    verdict: "INCOMPLETE",
    confidence: {
      score: 1,
      rationale: "No code was inspected, so there is no basis for confidence in the change.",
    },
    explanation: `The pinned snapshot of ${request.repository.fullName}#${request.pullRequest.number} could not be obtained, so the change was not reviewed.`,
    coverage: {
      standards: "not-performed",
      spec: request.requirements.length === 0 ? "unavailable" : "not-performed",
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
  { request, attemptId }: AttemptInput<ReviewRequest>,
): string {
  const { snapshot, changed, rules, requirements } = facts;
  const { pullRequest, repository } = request;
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
    requirements.sources.length > 0
      ? `Requirement sources (read_requirement_source):\n${requirements.sources.map(requirementSourceLine).join("\n")}`
      : "No requirement source is linked: this is a general review, not a spec review.",
    ...descriptionLines(requirements),
  ].join("\n");
}
