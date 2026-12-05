import { describe, expect, it } from "vitest";
import {
  formatWalkthroughResult,
  parseWalkthroughReport,
  parseWalkthroughResult,
  WALKTHROUGH_REPORT_SCHEMA,
  WALKTHROUGH_RESULT_SCHEMA,
  type WalkthroughReport,
} from "./walkthrough-report.ts";

const HEAD = "a".repeat(40);
const report: WalkthroughReport = {
  schema: WALKTHROUGH_REPORT_SCHEMA,
  binding: {
    taskId: "813",
    attemptId: "explain-813-e1-a1",
    requestId: `github:1:pr:2:head:${HEAD}:automatic:explain`,
    repository: { id: 1, fullName: "acme/web" },
    pullRequest: { number: 2, headSha: HEAD, baseSha: "b".repeat(40) },
  },
  walkthrough: {
    changed: "Adds a refund path to payments.",
    works: "```mermaid\nflowchart LR\n  Request --> Refund\n```",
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
        walkthrough: { changed: "Adds refunds.", works: "```mermaid\nflowchart LR" },
      }),
    ).toThrow(/code fence/);
  });

  it("rejects a report without its binding", () => {
    const { binding: _, ...unbound } = report;
    expect(() => parseWalkthroughReport(unbound)).toThrow();
  });

  it("round-trips the completion result that names the stored report", () => {
    const result = {
      schema: WALKTHROUGH_RESULT_SCHEMA,
      attemptId: report.binding.attemptId,
      report: { message: "msg_1", attachment: "att_1", sha256: "c".repeat(64) },
    } as const;
    expect(parseWalkthroughResult(formatWalkthroughResult(result))).toEqual(result);
  });
});
