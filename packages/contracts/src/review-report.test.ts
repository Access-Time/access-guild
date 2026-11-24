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
  inspection: { files: ["src/payments.py", "AGENTS.md"], gaps: [] },
  ruleChanges: [],
  externalEvidence: [
    {
      kind: "ci",
      source: "GitHub check runs for the head commit",
      summary: "2 check runs: build success, lint failure",
    },
  ],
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

  it("rejects a finding at a file the review never inspected", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        findings: [{ ...report.findings[0], location: { path: "src/invented.py", line: 3 } }],
      }),
    ).toThrow(/inspected/);
  });

  it("rejects a finding whose line range ends before it starts", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        findings: [
          { ...report.findings[0], location: { path: "src/payments.py", line: 9, endLine: 4 } },
        ],
      }),
    ).toThrow(/endLine/);
  });

  it("rejects a performed standards review that does not say what it inspected", () => {
    const { inspection: _, ...uninspected } = report;
    expect(() => parseReviewReport(uninspected)).toThrow(/inspection/);
  });

  it("rejects a PASS verdict while required material went unread", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        verdict: "PASS",
        findings: [],
        inspection: {
          files: ["AGENTS.md"],
          gaps: [{ path: "src/payments.py", reason: "truncated" }],
        },
      }),
    ).toThrow(/PASS/);
  });

  it("keeps a weakening rule change visible as its own assessment", () => {
    const assessed = parseReviewReport({
      ...report,
      ruleChanges: [
        {
          path: "CODING_STANDARDS.md",
          change: "modified",
          assessment: "weakens",
          detail: "Drops the integer-cents rule the change itself breaks.",
        },
      ],
    });
    expect(assessed.ruleChanges?.[0]?.assessment).toBe("weakens");
    expect(() =>
      parseReviewReport({
        ...report,
        ruleChanges: [{ path: "AGENTS.md", change: "modified", assessment: "fine", detail: "x" }],
      }),
    ).toThrow();
  });

  it("accepts only CI as external evidence, never checks the reviewer claims to have run", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        externalEvidence: [{ kind: "tests-run", source: "reviewer", summary: "all green" }],
      }),
    ).toThrow();
  });

  it("still reads an earlier report that predates inspection records", () => {
    const placeholder = {
      ...report,
      verdict: "INCOMPLETE",
      findings: [],
      coverage: { standards: "not-performed", spec: "not-performed" },
      limitations: ["Code was not inspected."],
    } as Record<string, unknown>;
    delete placeholder.inspection;
    delete placeholder.ruleChanges;
    delete placeholder.externalEvidence;
    expect(parseReviewReport(placeholder).verdict).toBe("INCOMPLETE");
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
