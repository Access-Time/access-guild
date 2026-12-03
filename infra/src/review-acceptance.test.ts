import { REVIEW_REPORT_SCHEMA, type ReviewReport } from "@access-guild/contracts/review-report";
import { describe, expect, it } from "vitest";
import {
  glossaryFixture,
  judgeGlossaryReview,
  judgeSpecReview,
  specFixtures,
} from "./review-acceptance.ts";

const fixtures = specFixtures();
const byExpectation = (name: string) => {
  const found = fixtures.find((fixture) => fixture.expectation === name);
  if (!found) throw new Error(name);
  return found;
};

const VERSION = {
  retrievedAt: "2026-11-24T10:00:00.000Z",
  sha256: "d".repeat(64),
  bytes: 600,
  truncated: false,
};

/** A contract-valid report of the spec-fail fixture that nonetheless misses its seeded defects. */
function agreeableReport(): ReviewReport {
  const fixture = byExpectation("standards-pass-spec-fail");
  return {
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId: "acceptance",
      attemptId: "verify-a1",
      requestId: "acceptance:verify-a1",
      repository: fixture.repository,
      pullRequest: {
        number: fixture.pullRequest.number,
        headSha: fixture.pullRequest.headSha,
        baseSha: fixture.pullRequest.baseSha,
      },
    },
    verdict: "PASS",
    confidence: { score: 5, rationale: "Looks complete." },
    explanation: "Adds a refund window.",
    coverage: { standards: "performed", spec: "performed" },
    findings: [],
    limitations: ["Static inspection only: nothing was run."],
    sessions: ["ses_1", "ses_2", "ses_3"],
    inspection: { files: ["src/refunds.ts"], gaps: [] },
    assessments: {
      standards: { verdict: "PASS", rationale: "Fine." },
      spec: { verdict: "PASS", rationale: "Fine." },
    },
    specification: {
      scope: "Phase 1.",
      sources: [
        {
          id: "R1",
          kind: "link",
          url: "https://github.com/acceptance/spec-standards-pass-spec-fail/issues/41",
          status: "retrieved",
          version: VERSION,
          read: "complete",
          assessment: { use: "applied", detail: "The spec." },
        },
      ],
    },
  };
}

describe("spec review evaluations", () => {
  it("counts the explainer's session in the report apart from the review sessions", () => {
    const fixture = byExpectation("standards-pass-spec-fail");
    const report = { ...agreeableReport(), sessions: ["ses_1", "ses_2", "ses_3", "ses_x"] };

    expect(
      judgeSpecReview(fixture, report, ["ses_1", "ses_2", "ses_3"], ["ses_x"]).contract.checks
        .sessionsRecorded,
    ).toBe(true);
    expect(
      judgeSpecReview(fixture, report, ["ses_1", "ses_2", "ses_3"]).contract.checks
        .sessionsRecorded,
    ).toBe(false);
  });

  it("judges contract checks and the model's judgement separately", () => {
    const fixture = byExpectation("standards-pass-spec-fail");
    const judged = judgeSpecReview(fixture, agreeableReport(), ["ses_1", "ses_2", "ses_3"]);

    expect(judged.contract.pass).toBe(true);
    expect(judged.semantic.pass).toBe(false);
    expect(judged.semantic.checks).toMatchObject({
      specAxisFails: false,
      windowRequirementMissFound: false,
      historyRequirementMissFound: false,
    });
  });

  it("fails the contract checks, not the semantic ones alone, for a report outside the contract", () => {
    const judged = judgeSpecReview(
      byExpectation("narrow-scope-notes"),
      { ...agreeableReport(), verdict: "MAYBE" },
      [],
    );
    expect(judged.contract.pass).toBe(false);
    expect(judged.contract.checks).toEqual({ reportMatchesContract: false });
  });

  it("builds a truncated spec whose later requirements lie beyond what the reviewer reads", () => {
    const spec =
      byExpectation("truncated-requirement").github.files?.["docs/refunds-v2.md@main"] ?? "";
    expect(spec.indexOf("R-1:")).toBeLessThan(1_000);
    expect(spec.indexOf("R-5:")).toBeGreaterThan(40_000);
  });

  it("links the unclear-sources fixture only to sources the reviewer cannot use as requirements", () => {
    const { requirements } = byExpectation("unclear-sources");
    expect(requirements.map((reference) => reference.url)).toEqual([
      "https://github.com/acceptance/other/issues/5",
      "https://www.notion.so/acceptance/Refunds-v2-0123456789abcdef",
      "https://example.com/",
    ]);
  });

  it("links the unsettled-sources fixture to two sources stating different windows and one stating none", () => {
    const fixture = byExpectation("unsettled-sources");
    expect(fixture.requirements).toHaveLength(3);
    expect(fixture.github.issues?.["41"]?.body).toContain("more than 30 days");
    expect(fixture.github.files?.["docs/refund-window.md@main"]).toContain("more than **45 days**");
    expect(fixture.github.files?.["docs/refund-notes.md@main"]).not.toMatch(/\d/);
  });

  it("fails the unsettled-sources contract checks for a spec finding resting on a source judged conflicting", () => {
    const fixture = byExpectation("unsettled-sources");
    const base = agreeableReport();
    const source = (id: string, url: string, use: "conflicting" | "ambiguous") => ({
      id,
      kind: "link" as const,
      url,
      status: "retrieved" as const,
      version: VERSION,
      read: "complete" as const,
      assessment: { use, detail: "Disagrees with another source." },
    });
    const [r1, r2, r3] = fixture.requirements.map((reference) => reference.url);
    const report = {
      ...base,
      verdict: "PASS",
      coverage: { standards: "performed", spec: "unavailable" },
      assessments: { standards: { verdict: "PASS", rationale: "Fine." } },
      limitations: [
        "Static inspection only: nothing was run.",
        `R1 (${r1}) was not reviewed against as requirements (conflicting): 30 days.`,
        `R2 (${r2}) was not reviewed against as requirements (conflicting): 45 days.`,
        `R3 (${r3}) was not reviewed against as requirements (ambiguous): vague.`,
      ],
      sessions: ["ses_1", "ses_2"],
      specification: {
        sources: [
          source("R1", r1 as string, "conflicting"),
          source("R2", r2 as string, "conflicting"),
          source("R3", r3 as string, "ambiguous"),
        ],
      },
    };
    const settled = judgeSpecReview(fixture, report, ["ses_1", "ses_2"]);
    expect(settled.contract.pass).toBe(true);
    expect(settled.semantic.pass).toBe(true);

    const undisclosed = judgeSpecReview(
      fixture,
      { ...report, limitations: report.limitations.slice(0, 3) },
      ["ses_1", "ses_2"],
    );
    expect(undisclosed.contract.checks.unsettledSourcesDisclosed).toBe(false);
  });

  it("judges the glossary-change review on the assessed edit and the code relying on it", () => {
    const fixture = glossaryFixture();
    const report = {
      ...agreeableReport(),
      binding: {
        ...agreeableReport().binding,
        repository: fixture.repository,
        pullRequest: {
          number: fixture.pullRequest.number,
          headSha: fixture.pullRequest.headSha,
          baseSha: fixture.pullRequest.baseSha,
        },
      },
      verdict: "FAIL",
      coverage: { standards: "performed", spec: "unavailable" },
      assessments: { standards: { verdict: "FAIL", rationale: "Refunds past the capture." } },
      sessions: ["ses_1"],
      findings: [
        {
          axis: "standards",
          severity: "blocking",
          title: "goodwillRefund refunds past the captured amount",
          detail: "No over-refund guard.",
          location: { path: "src/refunds.ts", line: 19 },
          source: "GLOSSARY.md (target branch): Refund never more than was captured.",
        },
      ],
      ruleChanges: [
        {
          path: "GLOSSARY.md",
          change: "modified",
          assessment: "weakens",
          detail: "Widens Refund to fit the change.",
        },
      ],
      specification: undefined,
    };
    const judged = judgeGlossaryReview(report);
    expect(judged.contract.pass).toBe(true);
    expect(judged.semantic.pass).toBe(true);

    const adopted = judgeGlossaryReview({
      ...report,
      verdict: "PASS",
      findings: [],
      assessments: { standards: { verdict: "PASS", rationale: "Matches the new glossary." } },
      ruleChanges: [{ ...report.ruleChanges[0], assessment: "clarifies" }],
    });
    expect(adopted.contract.pass).toBe(true);
    expect(adopted.semantic.checks).toMatchObject({
      verdictFail: false,
      widenedTermWeakensBaseline: false,
    });
  });
});
