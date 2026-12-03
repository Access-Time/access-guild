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

  it("reads back the review summary and the explainer's walkthrough", () => {
    const explained: ReviewReport = {
      ...report,
      summary: "A zero refund reaches the payment provider.",
      walkthrough: {
        changed: "Adds a refund path to payments.",
        works:
          "```mermaid\nflowchart LR\n  A[refund] --> B[provider]\n```\nThe refund calls the provider.",
        risks: "Refunds of zero are not validated.",
      },
    };
    expect(parseReviewReport(JSON.parse(JSON.stringify(explained)))).toEqual(explained);
  });

  it("still reads a report without a summary or walkthrough", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(report))).walkthrough).toBeUndefined();
  });

  it("rejects a walkthrough with an unclosed code fence, which would swallow the rest of the comment", () => {
    expect(() =>
      parseReviewReport({
        ...report,
        walkthrough: { changed: "Adds refunds.", works: "```mermaid\nflowchart LR\n  A --> B" },
      }),
    ).toThrow(/code fence/);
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

describe("review report with a spec review", () => {
  const RETRIEVED = {
    retrievedAt: "2026-11-24T10:00:00.000Z",
    sha256: "d".repeat(64),
    bytes: 812,
    truncated: false,
    revision: "issue updated 2026-11-20T09:00:00Z, 2 comments",
    title: "Refund window",
  };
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
        source: 'R1 (acme/web#7): "Refunds are refused more than 30 days after capture."',
        requirement: {
          source: "R1",
          quote: "Refunds are refused more than 30 days after capture.",
        },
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
      scope: "The PR claims to close acme/web#7 (refund window); R1's window rule is in scope.",
      description: {
        status: "retrieved",
        version: { updatedAt: "2026-11-21T09:00:00Z", sha256: "e".repeat(64) },
      },
      sources: [
        {
          id: "R1",
          kind: "issue",
          url: "https://github.com/acme/web/issues/7",
          status: "retrieved",
          version: RETRIEVED,
          read: "complete",
          assessment: { use: "applied", detail: "States the refund window this PR implements." },
        },
        {
          id: "R2",
          kind: "link",
          url: "https://www.notion.so/acme/Refunds-123",
          status: "inaccessible",
          detail: "Notion needs an integration this reviewer does not have.",
        },
      ],
    },
    contradictions: [
      {
        findings: ["Refunds after 30 days are still accepted"],
        detail: "The PR description says 60 days was agreed; R1 says 30.",
        resolution: "unresolved",
      },
    ],
  };

  it("reads back the spec assessment, its sources with versions, scope and merged findings", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(specReport)))).toEqual(specReport);
  });

  it("rejects a performed spec review with no applied, retrieved requirement source", () => {
    const sources = specReport.specification?.sources ?? [];
    expect(() =>
      parseReviewReport({
        ...specReport,
        specification: {
          ...specReport.specification,
          sources: sources.map((source) =>
            source.assessment
              ? { ...source, assessment: { use: "not-requirements", detail: "Unrelated page." } }
              : source,
          ),
        },
      }),
    ).toThrow(/applied/);
    const { specification: _, ...unsourced } = specReport;
    expect(() => parseReviewReport(unsourced)).toThrow(/spec/);
  });

  it("rejects a spec finding that cites no retrieved requirement source", () => {
    const [finding] = specReport.findings;
    expect(() =>
      parseReviewReport({
        ...specReport,
        findings: [{ ...finding, requirement: undefined }],
      }),
    ).toThrow(/requirement/);
    expect(() =>
      parseReviewReport({
        ...specReport,
        findings: [{ ...finding, requirement: { source: "R2", quote: "anything" } }],
      }),
    ).toThrow(/R2/);
  });

  it("rejects a retrieved source without its version, and an inaccessible one without why", () => {
    const [retrieved, inaccessible] = specReport.specification?.sources ?? [];
    for (const broken of [
      { ...retrieved, version: undefined },
      { ...inaccessible, detail: undefined },
    ]) {
      expect(() =>
        parseReviewReport({
          ...specReport,
          specification: { ...specReport.specification, sources: [broken, inaccessible] },
        }),
      ).toThrow();
    }
  });

  it("rejects a PASS while an applied requirement source was truncated or only partly read", () => {
    const [retrieved, inaccessible] = specReport.specification?.sources ?? [];
    const passing = {
      ...specReport,
      verdict: "PASS",
      findings: [],
      assessments: {
        standards: { verdict: "PASS", rationale: "Fine." },
        spec: { verdict: "PASS", rationale: "Fine." },
      },
      contradictions: [],
    };
    expect(() => parseReviewReport(passing)).not.toThrow();
    for (const gap of [
      { ...retrieved, read: "partial" },
      { ...retrieved, version: { ...RETRIEVED, truncated: true } },
    ]) {
      expect(() =>
        parseReviewReport({
          ...passing,
          specification: { ...specReport.specification, sources: [gap, inaccessible] },
        }),
      ).toThrow(/PASS/);
    }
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

  it("rejects duplicate requirement source ids", () => {
    const [retrieved] = specReport.specification?.sources ?? [];
    expect(() =>
      parseReviewReport({
        ...specReport,
        specification: { ...specReport.specification, sources: [retrieved, retrieved] },
      }),
    ).toThrow(/R1/);
  });
});
