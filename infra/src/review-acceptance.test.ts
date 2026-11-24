import { REVIEW_REPORT_SCHEMA, type ReviewReport } from "@access-guild/contracts/review-report";
import { describe, expect, it } from "vitest";
import { judgeSpecReview, specFixtures } from "./review-acceptance.ts";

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
});
