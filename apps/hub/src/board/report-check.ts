import type { ReviewRequest } from "@access-guild/contracts";
import type { ReportBinding } from "@access-guild/contracts/report-binding";
import { type ReviewReport, reviewReport } from "@access-guild/contracts/review-report";
import { walkthroughReport } from "@access-guild/contracts/walkthrough-report";
import type { Doc } from "../../convex/_generated/dataModel.js";
import type { TaskKind } from "../../convex/schema.ts";
import { refuse } from "./refusal.ts";

export const MAX_REPORT_BYTES = 10 * 1024 * 1024;

export type ReviewSummary = NonNullable<NonNullable<Doc<"tasks">["result"]>["review"]>;

export type CompletionSummary = ({ kind: "review" } & ReviewSummary) | { kind: "explain" };

export type CheckedReport = { sessions: string[]; review?: ReviewSummary };

export type ReportExpectation = {
  kind: TaskKind;
  taskId: string;
  attemptId: string;
  request: ReviewRequest;
  sha256: string;
  summary: CompletionSummary;
};

const CONTRACTS = {
  review: { name: "review report", schema: reviewReport },
  explain: { name: "walkthrough report", schema: walkthroughReport },
} as const;

export async function checkReport(
  file: Blob | null,
  expected: ReportExpectation,
): Promise<CheckedReport> {
  if (file === null) refuse("report-refused", "no stored file has this storage id");
  if (file.size > MAX_REPORT_BYTES) {
    refuse("report-refused", `the report is ${file.size} bytes, over ${MAX_REPORT_BYTES}`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if ((await sha256Hex(bytes)) !== expected.sha256) {
    refuse("report-refused", "the sha256 does not match the stored file");
  }
  const contract = CONTRACTS[expected.kind];
  const parsed = contract.schema.safeParse(parseJson(bytes));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
    refuse(
      "report-refused",
      `the report does not satisfy the ${contract.name} contract (${where}${issue?.message ?? "invalid"})`,
    );
  }
  const report = parsed.data;
  if (!bindingMatches(report.binding, expected)) {
    refuse("report-refused", "the report is bound to another task, attempt or PR snapshot");
  }
  const review = "verdict" in report ? reviewSummaryOf(report) : undefined;
  if (!summaryMatches(expected.summary, review)) {
    refuse("report-refused", "the summary does not match the report");
  }
  return review === undefined
    ? { sessions: report.sessions }
    : { sessions: report.sessions, review };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    refuse("report-refused", "the report is not JSON");
  }
}

function bindingMatches(binding: ReportBinding, expected: ReportExpectation): boolean {
  const { request } = expected;
  return (
    binding.taskId === expected.taskId &&
    binding.attemptId === expected.attemptId &&
    binding.requestId === request.requestId &&
    binding.repository.id === request.repository.id &&
    binding.repository.fullName === request.repository.fullName &&
    binding.pullRequest.number === request.pullRequest.number &&
    binding.pullRequest.headSha === request.pullRequest.head.sha &&
    binding.pullRequest.baseSha === request.pullRequest.base.sha
  );
}

function reviewSummaryOf(report: ReviewReport): ReviewSummary {
  const counts = new Map<string, number>();
  for (const { severity } of report.findings) {
    counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return {
    verdict: report.verdict,
    confidence: report.confidence.score,
    findings: Array.from(counts, ([severity, count]) => ({ severity, count })),
  };
}

function summaryMatches(summary: CompletionSummary, review: ReviewSummary | undefined): boolean {
  if (summary.kind === "explain" || review === undefined) {
    return summary.kind === "explain" && review === undefined;
  }
  return (
    summary.verdict === review.verdict &&
    summary.confidence === review.confidence &&
    sameCounts(summary.findings, review.findings)
  );
}

function sameCounts(given: ReviewSummary["findings"], found: ReviewSummary["findings"]): boolean {
  const nonZero = given.filter(({ count }) => count !== 0);
  return (
    nonZero.length === found.length &&
    found.every(({ severity, count }) =>
      nonZero.some((entry) => entry.severity === severity && entry.count === count),
    )
  );
}
