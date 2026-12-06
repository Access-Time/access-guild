import { createHash } from "node:crypto";
import type { ReviewRequest } from "@access-guild/contracts";
import { REVIEW_REPORT_SCHEMA, type ReviewReport } from "@access-guild/contracts/review-report";
import {
  WALKTHROUGH_REPORT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import type { Id } from "../convex/_generated/dataModel.js";
import type { HubTest } from "./hub.ts";

export type ReportBound = { taskId: Id<"tasks">; attemptId: string; request: ReviewRequest };

function bindingOf({ taskId, attemptId, request }: ReportBound) {
  return {
    taskId,
    attemptId,
    requestId: request.requestId,
    repository: { id: request.repository.id, fullName: request.repository.fullName },
    pullRequest: {
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    },
  };
}

export function failingReviewReport(bound: ReportBound): ReviewReport {
  return {
    schema: REVIEW_REPORT_SCHEMA,
    binding: bindingOf(bound),
    verdict: "FAIL",
    confidence: { score: 4, rationale: "The defect is visible in the diff and its caller." },
    explanation: "Adds a refund guard; a zero amount still reaches the payment provider.",
    coverage: { standards: "performed", spec: "unavailable" },
    findings: [
      {
        axis: "standards",
        severity: "blocking",
        title: "Zero refund accepted",
        detail: "A zero amount reaches the payment provider.",
        location: { path: "src/payments.py", line: 42 },
      },
      {
        axis: "standards",
        severity: "note",
        title: "Validation moved out of the shared helper",
        detail: "The old helper validated every money input; this file no longer calls it.",
        location: { path: "src/payments.py", line: 12 },
      },
      {
        axis: "standards",
        severity: "note",
        title: "Refund amount logged in full",
        detail: "The amount reaches the debug log.",
        location: { path: "src/payments.py", line: 50 },
      },
    ],
    limitations: ["Static inspection only: no project checks were run."],
    sessions: ["ses_review_1"],
    inspection: { files: ["src/payments.py", "AGENTS.md"], gaps: [] },
    ruleChanges: [],
  };
}

export function walkthroughReport(bound: ReportBound): WalkthroughReport {
  return {
    schema: WALKTHROUGH_REPORT_SCHEMA,
    binding: bindingOf(bound),
    walkthrough: {
      changed: "Adds a refund path to payments.",
      works: "The refund calls the provider.",
      risks: "Zero refunds are not validated.",
    },
    externalEvidence: [],
    sessions: ["ses_explain_1"],
  };
}

export type StoredReport = { storageId: Id<"_storage">; sha256: string };

export async function storeFile(t: HubTest, bytes: Uint8Array): Promise<StoredReport> {
  const storageId = await t.run((ctx) =>
    ctx.storage.store(new Blob([bytes], { type: "application/json" })),
  );
  return { storageId, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function storeReport(t: HubTest, report: unknown): Promise<StoredReport> {
  return storeFile(t, new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`));
}
