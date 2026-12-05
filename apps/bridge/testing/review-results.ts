import { createHash } from "node:crypto";
import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import {
  formatReviewResult,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import {
  formatWalkthroughResult,
  WALKTHROUGH_REPORT_SCHEMA,
  WALKTHROUGH_RESULT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import type { Board } from "@vercel/board";
import type { BridgeConfig } from "../src/admission.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import type { GitHubDouble } from "./github-double.ts";

export const CHANNEL = "review";
export const HEAD = "a".repeat(40);
export const NEW_HEAD = "c".repeat(40);
export const BASE = "b".repeat(40);
export const WEB = { id: 1001, fullName: "acme/web" };
export const REVIEWER_ACTOR = "board:client:reviewer";
export const EXPLAINER_ACTOR = "board:client:explainer";
export const PATCH = [
  "@@ -40,3 +40,6 @@ def refund(amount):",
  "     charge = find_charge()",
  "-    validate(amount)",
  "+    if amount < 0:",
  "+        raise ValueError(amount)",
  "+    reverse(charge, amount)",
  "     return charge",
  "@@ -90,2 +93,3 @@ def audit():",
  "     log()",
  "+    flush()",
  "     return",
].join("\n");

export function addReviewedPullRequest(github: GitHubDouble): void {
  github.addPullRequest({
    owner: "acme",
    repo: "web",
    repositoryId: WEB.id,
    number: 12,
    headSha: HEAD,
    baseSha: BASE,
    files: [
      { filename: "src/payments.py", patch: PATCH },
      { filename: "assets/logo.png", status: "modified" },
    ],
  });
  github.install(77, [WEB.id], {
    metadata: "read",
    pull_requests: "write",
    contents: "read",
  });
}

export function bridgeConfig(github: GitHubDouble, settings: Partial<BridgeConfig> = {}) {
  return {
    webhookSecret: WEBHOOK_SECRET,
    appId: github.appId,
    privateKey: github.privateKey,
    allowedRepositories: ["acme/web"],
    boardChannel: CHANNEL,
    githubApiUrl: github.url,
    reviewerActor: REVIEWER_ACTOR,
    explainerActor: EXPLAINER_ACTOR,
    ...settings,
  } satisfies BridgeConfig;
}

export function reviewRequest(): ReviewRequest {
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:${WEB.id}:pr:12:head:${HEAD}:automatic`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: "d-1",
      installationId: 77,
      receivedAt: "2026-11-24T10:00:00.000Z",
    },
    repository: { ...WEB, url: `https://github.com/${WEB.fullName}` },
    pullRequest: {
      number: 12,
      url: `https://github.com/${WEB.fullName}/pull/12`,
      head: { sha: HEAD, ref: "feature", repositoryFullName: WEB.fullName },
      base: { sha: BASE, ref: "main" },
      fromFork: false,
      checkoutRef: "refs/pull/12/head",
    },
    requirements: [],
  };
}

export function failingReport(taskId: string, attemptId = `review-${taskId}-e1-a1`): ReviewReport {
  return {
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId,
      attemptId,
      requestId: reviewRequest().requestId,
      repository: WEB,
      pullRequest: { number: 12, headSha: HEAD, baseSha: BASE },
    },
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
        source: "AGENTS.md: validate money at the boundary",
      },
      {
        axis: "standards",
        severity: "note",
        title: "Validation moved out of the shared helper",
        detail: "The old helper validated every money input; this file no longer calls it.",
        location: { path: "src/payments.py", line: 12 },
      },
    ],
    limitations: ["Static inspection only: no project checks were run."],
    sessions: ["ses_1"],
    inspection: { files: ["src/payments.py", "AGENTS.md"], gaps: [] },
    ruleChanges: [],
  };
}

export interface Completion {
  producer: Board;
  as: Board;
  report?: (taskId: string) => unknown;
  channel?: string;
  labels?: Record<string, string>;
  request?: ReviewRequest;
  result?: (result: Record<string, unknown>) => Record<string, unknown>;
}

export async function completedReview(options: Completion): Promise<string> {
  const worker = options.as;
  const { task } = await options.producer.tasks.create(options.channel ?? CHANNEL, {
    text: formatReviewTaskText(reviewRequest()),
    labels: {
      kind: "review",
      repository: WEB.fullName,
      pr: "12",
      head: HEAD,
      trigger: "automatic",
      ...options.labels,
    },
    noSync: true,
  });
  const claim = await worker.tasks.claim(task.id, { lease: 300 });
  const report = (options.report ?? failingReport)(task.id) as ReviewReport;
  const bytes = new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
  const file = await worker.upload({
    data: bytes,
    name: "review-report.json",
    type: "application/json",
  });
  const reply = await worker.reply(task.id, {
    text: "Review report (summary)",
    attachments: [file],
    noSync: true,
  });
  const result = {
    schema: REVIEW_RESULT_SCHEMA,
    attemptId: report.binding?.attemptId ?? "review-x",
    verdict: report.verdict ?? "FAIL",
    report: {
      message: reply.id,
      attachment: file.id,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  await claim.complete(
    options.result
      ? JSON.stringify(options.result(result))
      : formatReviewResult(result as Parameters<typeof formatReviewResult>[0]),
  );
  return task.id;
}

export const EXPLAIN_REQUEST_ID = `${reviewRequest().requestId}:explain`;

export function walkthroughReport(
  taskId: string,
  attemptId = `explain-${taskId}-e1-a1`,
): WalkthroughReport {
  return {
    schema: WALKTHROUGH_REPORT_SCHEMA,
    binding: {
      taskId,
      attemptId,
      requestId: EXPLAIN_REQUEST_ID,
      repository: WEB,
      pullRequest: { number: 12, headSha: HEAD, baseSha: BASE },
    },
    walkthrough: {
      changed: "Adds a refund path to payments.",
      works:
        "```mermaid\nflowchart LR\n  Refund --> Provider\n```\nThe refund calls the provider. Ask @octocat <img src=x>.",
      risks: "Zero refunds are not validated.",
    },
    externalEvidence: [
      { kind: "ci", source: "GitHub check runs for the head commit", summary: "2 passed" },
    ],
    sessions: ["ses_2"],
  };
}

export async function completedExplain(options: Completion): Promise<string> {
  const worker = options.as;
  const { task } = await options.producer.tasks.create(options.channel ?? CHANNEL, {
    text: formatReviewTaskText(
      options.request ?? { ...reviewRequest(), requestId: EXPLAIN_REQUEST_ID },
    ),
    labels: {
      kind: "explain",
      repository: WEB.fullName,
      pr: "12",
      head: options.request?.pullRequest.head.sha ?? HEAD,
      trigger: "automatic",
      ...options.labels,
    },
    noSync: true,
  });
  const claim = await worker.tasks.claim(task.id, { lease: 300 });
  const report = (options.report ?? walkthroughReport)(task.id) as WalkthroughReport;
  const bytes = new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
  const file = await worker.upload({
    data: bytes,
    name: "walkthrough-report.json",
    type: "application/json",
  });
  const reply = await worker.reply(task.id, {
    text: "Walkthrough report (summary)",
    attachments: [file],
    noSync: true,
  });
  const result = {
    schema: WALKTHROUGH_RESULT_SCHEMA,
    attemptId: report.binding?.attemptId ?? "explain-x",
    report: {
      message: reply.id,
      attachment: file.id,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  await claim.complete(
    options.result
      ? JSON.stringify(options.result(result))
      : formatWalkthroughResult(result as Parameters<typeof formatWalkthroughResult>[0]),
  );
  return task.id;
}
