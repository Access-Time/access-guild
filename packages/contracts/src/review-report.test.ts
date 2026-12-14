import { describe, expect, it } from "vitest";
import { parseReviewReport, REVIEW_REPORT_SCHEMA, type ReviewReport } from "./review-report.ts";

const HEAD = "a".repeat(40);
const report: ReviewReport = {
  schema: REVIEW_REPORT_SCHEMA,
  binding: {
    taskId: "812",
    attemptId: "review-812-e1",
    requestId: `github:1:pr:2@${HEAD}:automatic`,
    repository: { id: 1, fullName: "acme/web" },
    pullRequest: { number: 2, headSha: HEAD, baseSha: "b".repeat(40) },
  },
  verdict: "FAIL",
  confidence: { score: 2, rationale: "The defect is visible in the diff and its caller." },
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

  it("reads back the review summary", () => {
    const summarized: ReviewReport = {
      ...report,
      summary: "A zero refund reaches the payment provider.",
    };
    expect(parseReviewReport(JSON.parse(JSON.stringify(summarized)))).toEqual(summarized);
  });

  it("still reads a report without a summary", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(report))).summary).toBeUndefined();
  });

  it("rejects a walkthrough, which only an explain task returns", () => {
    expect(() =>
      parseReviewReport({ ...report, walkthrough: { body: "Adds refunds." } }),
    ).toThrow();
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

describe("review report with a spec review", () => {
  const QUOTE = "Refunds are refused more than 30 days after capture.";
  const specReport: ReviewReport = {
    ...report,
    coverage: { standards: "performed", spec: "performed" },
    findings: [
      {
        axis: "spec",
        severity: "blocking",
        title: "Refunds after 30 days are still accepted",
        detail: "The window check uses 60 days.",
        location: { path: "src/payments.py", line: 42 },
        source: `SPEC: "${QUOTE}"`,
        requirement: { source: "SPEC", quote: QUOTE },
        merged: [
          {
            axis: "standards",
            severity: "note",
            title: "Magic number for the refund window",
            source: "CODING_STANDARDS.md: name constants",
          },
        ],
      },
    ],
    assessments: {
      standards: { verdict: "PASS", rationale: "No rule violated in the changed code." },
      spec: { verdict: "FAIL", rationale: "The in-scope window requirement is missed." },
    },
    specification: {
      scope: "The spec's refund window rule is in scope.",
      spec: { status: "present", sha256: "d".repeat(64), bytes: 812, read: "complete" },
    },
    contradictions: [
      {
        findings: ["Refunds after 30 days are still accepted"],
        detail: "The PR description says 60 days was agreed; SPEC says 30.",
        resolution: "unresolved",
      },
    ],
  };

  it("reads back the spec assessment, the spec entry, its scope and merged findings", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(specReport)))).toEqual(specReport);
  });

  it("rejects a performed spec review without a spec", () => {
    expect(() =>
      parseReviewReport({
        ...specReport,
        specification: { spec: { status: "absent", confirmedBy: "octo-maintainer" } },
      }),
    ).toThrow(/performed spec review needs a spec/);
    const { specification: _, ...unspecified } = specReport;
    expect(() => parseReviewReport(unspecified)).toThrow(/performed spec review needs a spec/);
  });

  it("rejects a performed spec review that states no scope", () => {
    expect(() =>
      parseReviewReport({
        ...specReport,
        specification: { spec: specReport.specification?.spec },
      }),
    ).toThrow(/scope/);
  });

  it("rejects a spec finding that does not cite a quote from SPEC", () => {
    const [finding] = specReport.findings;
    expect(() =>
      parseReviewReport({ ...specReport, findings: [{ ...finding, requirement: undefined }] }),
    ).toThrow(/must cite SPEC/);
    expect(() =>
      parseReviewReport({
        ...specReport,
        findings: [{ ...finding, requirement: { source: "ISSUE-7", quote: QUOTE } }],
      }),
    ).toThrow();
  });

  it("rejects a PASS while the spec was only partly read", () => {
    const passing = {
      ...specReport,
      verdict: "PASS",
      confidence: { score: 4, rationale: "The window matches." },
      findings: [],
      assessments: {
        standards: { verdict: "PASS", rationale: "Fine." },
        spec: { verdict: "PASS", rationale: "Fine." },
      },
      contradictions: [],
    };
    expect(() => parseReviewReport(passing)).not.toThrow();
    expect(() =>
      parseReviewReport({
        ...passing,
        specification: {
          ...specReport.specification,
          spec: { status: "present", sha256: "d".repeat(64), bytes: 812, read: "partial" },
        },
      }),
    ).toThrow(/PASS/);
  });

  it("keeps axis results consistent with the overall verdict and the blocking findings", () => {
    expect(() =>
      parseReviewReport({
        ...specReport,
        assessments: { ...specReport.assessments, spec: { verdict: "PASS", rationale: "x" } },
      }),
    ).toThrow(/FAIL/);
    expect(() =>
      parseReviewReport({
        ...specReport,
        assessments: { ...specReport.assessments, standards: { verdict: "FAIL", rationale: "x" } },
      }),
    ).toThrow(/standards/);
  });
});

describe("review report without a spec", () => {
  const confirmed: ReviewReport = {
    ...report,
    specification: { spec: { status: "absent", confirmedBy: "octo-maintainer" } },
  };

  it("reads back a manual review that a person with write access confirmed without a spec", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(confirmed)))).toEqual(confirmed);
  });

  it("rejects a review without a spec that does not state the confirmation", () => {
    expect(() =>
      parseReviewReport({ ...report, specification: { spec: { status: "absent" } } }),
    ).toThrow();
  });

  it("rejects a spec scope without a spec", () => {
    expect(() =>
      parseReviewReport({
        ...confirmed,
        specification: { ...confirmed.specification, scope: "Everything." },
      }),
    ).toThrow(/scope needs a spec/);
  });
});
