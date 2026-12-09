import { describe, expect, it } from "vitest";
import {
  parseWalkthroughReport,
  WALKTHROUGH_LIMITS,
  WALKTHROUGH_REPORT_SCHEMA,
  type WalkthroughReport,
} from "./walkthrough-report.ts";

const HEAD = "a".repeat(40);
const report: WalkthroughReport = {
  schema: WALKTHROUGH_REPORT_SCHEMA,
  binding: {
    taskId: "813",
    attemptId: "explain-813-e1-a1",
    requestId: `github:1:pr:2@${HEAD}:automatic:explain`,
    repository: { id: 1, fullName: "acme/web" },
    pullRequest: { number: 2, headSha: HEAD, baseSha: "b".repeat(40) },
  },
  walkthrough: {
    body: "Adds a refund path to payments.\n\n```mermaid\nflowchart LR\n  Request --> Refund\n```",
  },
  externalEvidence: [],
  sessions: ["ses_1"],
};

describe("walkthrough report accepted on an explain task", () => {
  it("reads back a walkthrough report exactly", () => {
    expect(parseWalkthroughReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });

  it("rejects a walkthrough with an unclosed code fence", () => {
    expect(() =>
      parseWalkthroughReport({
        ...report,
        walkthrough: { body: "```mermaid\nflowchart LR" },
      }),
    ).toThrow(/code fence/);
  });

  it("takes a body up to its limit and rejects a longer one", () => {
    const body = (length: number) => ({ ...report, walkthrough: { body: "a".repeat(length) } });
    expect(() => parseWalkthroughReport(body(WALKTHROUGH_LIMITS.body))).not.toThrow();
    expect(() => parseWalkthroughReport(body(WALKTHROUGH_LIMITS.body + 1))).toThrow();
  });

  it("rejects more CI evidence than the head's one summary", () => {
    const ci = { kind: "ci", source: "GitHub check runs", summary: "2 passed" };
    expect(() => parseWalkthroughReport({ ...report, externalEvidence: [ci, ci] })).toThrow();
  });

  it("rejects a report without its binding", () => {
    const { binding: _, ...unbound } = report;
    expect(() => parseWalkthroughReport(unbound)).toThrow();
  });
});
