import { describe, expect, it } from "vitest";
import {
  formatReviewResult,
  parseReviewReport,
  parseReviewResult,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "./review-report.ts";

const HEAD = "a".repeat(40);
const report: ReviewReport = {
  schema: REVIEW_REPORT_SCHEMA,
  binding: {
    taskId: "812",
    attemptId: "review-812-e1",
    requestId: `github:1:pr:2:head:${HEAD}:automatic`,
    repository: { id: 1, fullName: "acme/web" },
    pullRequest: { number: 2, headSha: HEAD, baseSha: "b".repeat(40) },
  },
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The defect is visible in the diff and its caller." },
  explanation: "Adds a refund path; the amount is not validated before the charge is reversed.",
  coverage: { standards: "performed", spec: "unavailable" },
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Zero refund accepted",
      detail: "A zero amount reaches the payment provider.",
      location: { path: "src/payments.py", line: 42 },
      source: "AGENTS.md: validate money at the boundary",
    },
  ],
  limitations: ["Static inspection only: no project checks were run."],
  sessions: ["ses_1"],
};

describe("review report accepted on a review task", () => {
  it("reads back a defect-finding general review exactly", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });

  it("rejects a confidence outside 1 to 5 or not a whole number", () => {
    for (const score of [0, 6, 3.5]) {
      expect(() =>
        parseReviewReport({ ...report, confidence: { ...report.confidence, score } }),
      ).toThrow();
    }
  });

  it("rejects a FAIL verdict without a blocking finding", () => {
    expect(() => parseReviewReport({ ...report, findings: [] })).toThrow(/FAIL/);
  });

  it("rejects a PASS verdict that keeps a blocking finding", () => {
    expect(() => parseReviewReport({ ...report, verdict: "PASS" })).toThrow(/PASS/);
  });

  it("rejects a PASS verdict when standards were not reviewed", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        verdict: "PASS",
        findings: [],
        coverage: { standards: "not-performed", spec: "unavailable" },
      }),
    ).toThrow(/PASS/);
  });

  it("rejects spec findings when no spec review was performed", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        findings: [{ ...report.findings[0], axis: "spec" }],
      }),
    ).toThrow(/spec/);
  });

  it("rejects an INCOMPLETE verdict that states no limitation", () => {
    expect(() =>
      parseReviewReport({ ...report, verdict: "INCOMPLETE", findings: [], limitations: [] }),
    ).toThrow(/INCOMPLETE/);
  });

  it("rejects a report bound to a short or missing snapshot", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        binding: { ...report.binding, pullRequest: { number: 2, headSha: "abc", baseSha: HEAD } },
      }),
    ).toThrow();
  });
});

describe("review result naming the accepted report", () => {
  const result = {
    schema: REVIEW_RESULT_SCHEMA,
    attemptId: "review-812-e1",
    verdict: "FAIL",
    report: { message: "820", attachment: "att_1", sha256: "c".repeat(64) },
  } as const;

  it("reads back what the reviewer completed the task with", () => {
    expect(parseReviewResult(formatReviewResult(result))).toEqual(result);
  });

  it("refuses a completion result that names no accepted report", () => {
    expect(() => parseReviewResult("looks good to me")).toThrow();
  });
});
