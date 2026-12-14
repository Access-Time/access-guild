import { describe, expect, it } from "vitest";
import {
  parseReviewReport,
  parseStoredReviewReport,
  REVIEW_REPORT_SCHEMA,
  type ReviewFinding,
  type ReviewReport,
  readPreviousReview,
} from "./review-report.ts";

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

describe("review report with follow-ups on a previous review", () => {
  const carried: ReviewFinding = {
    axis: "standards",
    severity: "blocking",
    title: "Zero refund still accepted for partial refunds",
    detail: "Full refunds now reject zero; partial refunds still pass it to the provider.",
    location: { path: "src/payments.py", line: 51 },
    source: "AGENTS.md: validate money at the boundary",
    earlier: "E1",
  };
  const followedUp: ReviewReport = {
    ...report,
    findings: [carried],
    resolved: [{ earlier: "E2", reason: "The amount is now validated at the boundary." }],
    withdrawn: [{ earlier: "E3", reason: "The helper is used only in tests." }],
  };

  it("is version v2 of the review report contract", () => {
    expect(REVIEW_REPORT_SCHEMA).toBe("access-guild.review-report/v2");
  });

  it("reads back carried, resolved and withdrawn follow-ups exactly", () => {
    expect(parseReviewReport(JSON.parse(JSON.stringify(followedUp)))).toEqual(followedUp);
  });

  it("accepts a FAIL whose only blocking finding is a carried finding", () => {
    expect(parseReviewReport({ ...followedUp, findings: [carried] }).verdict).toBe("FAIL");
  });

  it("refuses a PASS that keeps a carried blocking finding", () => {
    expect(() => parseReviewReport({ ...followedUp, verdict: "PASS" })).toThrow(/PASS/);
  });

  it("counts a carried blocking finding for its axis result", () => {
    expect(() =>
      parseReviewReport({
        ...followedUp,
        assessments: { standards: { verdict: "PASS", rationale: "Fine." } },
      }),
    ).toThrow(/standards result with a blocking standards finding must be FAIL/);
    expect(
      parseReviewReport({
        ...followedUp,
        assessments: { standards: { verdict: "FAIL", rationale: "Still accepts zero." } },
      }).assessments?.standards?.verdict,
    ).toBe("FAIL");
  });

  it("refuses a follow-up that names no earlier finding id", () => {
    for (const earlier of ["1", "E0", "F1", "e1"]) {
      expect(() =>
        parseReviewReport({ ...followedUp, findings: [{ ...carried, earlier }] }),
      ).toThrow();
      expect(() =>
        parseReviewReport({ ...followedUp, resolved: [{ earlier, reason: "Fixed." }] }),
      ).toThrow();
    }
  });

  it("refuses a resolved or withdrawn entry without a one-line reason", () => {
    for (const reason of ["", "Fixed.\nAlso renamed."]) {
      expect(() =>
        parseReviewReport({ ...followedUp, withdrawn: [{ earlier: "E3", reason }] }),
      ).toThrow();
    }
  });

  it("refuses two follow-ups for one earlier finding", () => {
    expect(() =>
      parseReviewReport({
        ...followedUp,
        resolved: [{ earlier: "E1", reason: "Fixed." }],
      }),
    ).toThrow(/E1/);
  });

  it("refuses a report that still names the v1 contract", () => {
    expect(() =>
      parseReviewReport({ ...report, schema: "access-guild.review-report/v1" }),
    ).toThrow();
  });
});

describe("stored review report read as a previous review", () => {
  const note: ReviewFinding = {
    axis: "standards",
    severity: "note",
    title: "Refund helper is untested",
    detail: "No test covers the partial refund branch.",
    source: "CODING_STANDARDS.md: test behavior at public seams",
  };
  const v1 = JSON.parse(
    JSON.stringify({
      ...report,
      schema: "access-guild.review-report/v1",
      findings: [...report.findings, note],
    }),
  );
  const v2: ReviewReport = {
    ...report,
    findings: [
      { ...note, earlier: "E2" },
      {
        axis: "standards",
        severity: "blocking",
        title: "Refund reversal is not idempotent",
        detail: "A retried webhook reverses the charge twice.",
        location: { path: "src/payments.py", line: 77, endLine: 80 },
        source: "AGENTS.md: webhooks are retried",
      },
    ],
    resolved: [{ earlier: "E1", reason: "Zero amounts are now rejected." }],
  };

  it("reads a v1 report's findings in report order as E1 to En", () => {
    expect(readPreviousReview(v1)).toEqual({
      headSha: HEAD,
      findings: [
        {
          id: "E1",
          axis: "standards",
          severity: "blocking",
          title: "Zero refund accepted",
          detail: "A zero amount reaches the payment provider.",
          location: { path: "src/payments.py", line: 42 },
        },
        {
          id: "E2",
          axis: "standards",
          severity: "note",
          title: "Refund helper is untested",
          detail: "No test covers the partial refund branch.",
        },
      ],
    });
  });

  it("reads a v2 report's findings, carried ones included, and not its closed follow-ups", () => {
    expect(readPreviousReview(JSON.parse(JSON.stringify(v2)))).toEqual({
      headSha: HEAD,
      findings: [
        {
          id: "E1",
          axis: "standards",
          severity: "note",
          title: "Refund helper is untested",
          detail: "No test covers the partial refund branch.",
        },
        {
          id: "E2",
          axis: "standards",
          severity: "blocking",
          title: "Refund reversal is not idempotent",
          detail: "A retried webhook reverses the charge twice.",
          location: { path: "src/payments.py", line: 77, endLine: 80 },
        },
      ],
    });
  });

  it("reads a review without findings as a previous review with no earlier findings", () => {
    const passed = {
      ...report,
      verdict: "PASS",
      confidence: { score: 4, rationale: "Small and covered." },
      findings: [],
    };
    expect(readPreviousReview(passed).findings).toEqual([]);
  });

  it("refuses a stored report that breaks its contract", () => {
    expect(() => readPreviousReview({ ...v1, verdict: "PASS" })).toThrow(/PASS/);
    expect(() => readPreviousReview({ ...v1, schema: "access-guild.review-report/v3" })).toThrow();
  });

  it("refuses follow-ups in a v1 report", () => {
    expect(() =>
      parseStoredReviewReport({ ...v1, resolved: [{ earlier: "E1", reason: "Fixed." }] }),
    ).toThrow(/v1/);
    expect(() => parseStoredReviewReport({ ...v1, withdrawn: [] })).toThrow(/v1/);
  });

  it("accepts both versions as stored reports", () => {
    expect(parseStoredReviewReport(v1).schema).toBe("access-guild.review-report/v1");
    expect(parseStoredReviewReport(JSON.parse(JSON.stringify(v2)))).toEqual(v2);
  });
});
