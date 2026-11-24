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
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeConfig } from "./admission.ts";
import {
  PUBLISHER_PROFILE,
  publicationMarker,
  publicationWatcher,
  publishCompletedReview,
} from "./publication.ts";
import { type PublicationRecord, publicationRecords } from "./publication-record.ts";
import { WEBHOOK_SECRET } from "./test-support/deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./test-support/github-double.ts";

const CHANNEL = "review";
const HEAD = "a".repeat(40);
const NEW_HEAD = "c".repeat(40);
const BASE = "b".repeat(40);
const WEB = { id: 1001, fullName: "acme/web" };
const PATCH = [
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

let github: GitHubDouble;
let team: Board;
let bridge: Board;
let reviewer: Board;
let other: Board;
let logs: Record<string, unknown>[];
let settings: Partial<BridgeConfig>;

beforeEach(async () => {
  logs = [];
  settings = {};
  github = await startGitHubDouble();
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
  team = board({
    backend: local({ memory: true }),
    watch: {
      [PUBLISHER_PROFILE]: publicationWatcher({
        channel: CHANNEL,
        config: () => config(),
        producerActor: async () => (await bridge.me()).actor,
        log: (entry) => logs.push(entry),
      }),
    },
  });
  bridge = team.as("github-bridge");
  reviewer = team.as("reviewer");
  other = team.as("intruder");
});

afterEach(async () => {
  await github.close();
});

function config(): BridgeConfig {
  return {
    webhookSecret: WEBHOOK_SECRET,
    appId: github.appId,
    privateKey: github.privateKey,
    allowedRepositories: ["acme/web"],
    reviewChannel: CHANNEL,
    githubApiUrl: github.url,
    reviewerActor: "board:client:reviewer",
    ...settings,
  };
}

function reviewRequest(): ReviewRequest {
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

function failingReport(taskId: string, attemptId = `review-${taskId}-e1-a1`): ReviewReport {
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

interface Completion {
  /** Report to store, or a function of the task id. */
  report?: (taskId: string) => unknown;
  /** Who claims, stores and completes; the reviewer by default. */
  as?: Board;
  /** Who made the task; the bridge producer by default. */
  producer?: Board;
  channel?: string;
  labels?: Record<string, string>;
  /** Changes the completion result after it was formed. */
  result?: (result: Record<string, unknown>) => Record<string, unknown>;
}

/** A review task the bridge admitted, reviewed and completed with an accepted report on Board. */
async function completedReview(options: Completion = {}): Promise<string> {
  const worker = options.as ?? reviewer;
  const { task } = await (options.producer ?? bridge).tasks.create(options.channel ?? CHANNEL, {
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

/** The task's publication records, waiting until one with a final status is there. */
async function settled(taskId: string, timeoutMs = 5_000): Promise<PublicationRecord[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { replies } = await bridge.thread(taskId, { limit: 100 });
    const records = publicationRecords(replies);
    if (records.some((record) => record.status !== "pending")) return records;
    if (Date.now() > deadline) return records;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const reviewsOnPr = () => github.reviews(WEB.fullName, 12);

describe("publishing an accepted review result to GitHub", () => {
  it("publishes a defect-finding report as one COMMENT review on the reviewed commit and records its receipt on Board", async () => {
    const taskId = await completedReview();
    const records = await settled(taskId);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    const [review] = reviews;
    expect(review?.event).toBe("COMMENT");
    expect(review?.commitId).toBe(HEAD);
    expect(review?.body).toContain("FAIL");
    expect(review?.body).toContain(HEAD);
    expect(review?.body).toContain("Zero refund accepted");
    expect(review?.body).toContain("4/5");
    expect(review?.body).toContain("Static inspection only");
    expect(review?.comments).toEqual([
      expect.objectContaining({ path: "src/payments.py", line: 42, side: "RIGHT" }),
    ]);

    const published = records.find((record) => record.status === "published");
    expect(published).toMatchObject({
      taskId,
      attemptId: `review-${taskId}-e1-a1`,
      reviewedHead: HEAD,
      review: {
        id: review?.id,
        url: `https://github.com/acme/web/pull/12#pullrequestreview-${review?.id}`,
        commitId: HEAD,
      },
    });
    expect(review?.body).toContain(published?.marker);
    const { message: root } = await bridge.thread(taskId, { limit: 1 });
    expect(root.task?.state).toBe("completed");
    expect(root.labels.publication).toBe("published");
  });

  it("keeps findings without a valid changed-line placement in the summary with the reason, never on another line", async () => {
    const taskId = await completedReview({
      report: (id) => {
        const report = failingReport(id);
        report.inspection = {
          files: ["src/payments.py", "assets/logo.png", "src/other.py", "AGENTS.md"],
          gaps: [],
        };
        report.findings = [
          ...report.findings,
          {
            axis: "standards",
            severity: "note",
            title: "Range inside one hunk",
            detail: "The new guard and the reversal belong together.",
            location: { path: "src/payments.py", line: 42, endLine: 44 },
          },
          {
            axis: "standards",
            severity: "note",
            title: "Range across two hunks",
            detail: "Spans unrelated code.",
            location: { path: "src/payments.py", line: 44, endLine: 94 },
          },
          {
            axis: "standards",
            severity: "note",
            title: "Binary asset changed",
            detail: "The logo changed without a note.",
            location: { path: "assets/logo.png", line: 1 },
          },
          {
            axis: "standards",
            severity: "note",
            title: "Unchanged caller",
            detail: "The caller still passes floats.",
            location: { path: "src/other.py", line: 7 },
          },
          {
            axis: "standards",
            severity: "note",
            title: "Whole-file concern",
            detail: "The module mixes I/O and money rules.",
            location: { path: "src/payments.py" },
          },
        ];
        return report;
      },
    });
    const records = await settled(taskId);

    const [review] = reviewsOnPr();
    expect(
      review?.comments.map(({ path, line, start_line }) => ({ path, line, start_line })),
    ).toEqual([
      { path: "src/payments.py", line: 42, start_line: undefined },
      { path: "src/payments.py", line: 44, start_line: 42 },
    ]);
    const body = review?.body ?? "";
    expect(body).toContain("Validation moved out of the shared helper");
    expect(body).toContain("line 12 of src/payments.py is not in the PR's diff");
    expect(body).toContain("lines 44-94 of src/payments.py are not one hunk of the PR's diff");
    expect(body).toContain("GitHub shows no diff for assets/logo.png");
    expect(body).toContain("src/other.py is not a changed file of the PR");
    expect(body).toContain("Whole-file concern");
    expect(body).toContain("The module mixes I/O and money rules.");
    expect(records.find((record) => record.status === "published")?.review).toMatchObject({
      inlineComments: 2,
      summaryOnlyFindings: 5,
    });
  });

  it("publishes a passing general review disclosing that no specification was available", async () => {
    const taskId = await completedReview({
      report: (id) => ({
        ...failingReport(id),
        verdict: "PASS",
        confidence: { score: 5, rationale: "Small change, read in full." },
        findings: [],
      }),
    });
    await settled(taskId);

    const [review] = reviewsOnPr();
    expect(review?.event).toBe("COMMENT");
    expect(review?.comments).toEqual([]);
    expect(review?.body).toContain("Assessment: PASS");
    expect(review?.body).toContain(
      "No accessible specification: this is a general review. It does not claim compliance with any requirements.",
    );
    expect(review?.body).toContain("not an approval");
  });

  it("publishes an INCOMPLETE report as incomplete, never as a full PASS", async () => {
    const taskId = await completedReview({
      report: (id) => ({
        ...failingReport(id),
        verdict: "INCOMPLETE",
        findings: [],
        inspection: {
          files: ["AGENTS.md"],
          gaps: [{ path: "src/payments.py", reason: "unreadable" }],
        },
        limitations: ["src/payments.py could not be read as text."],
      }),
    });
    await settled(taskId);

    const body = reviewsOnPr()[0]?.body ?? "";
    expect(body).toContain("Assessment: INCOMPLETE");
    expect(body).toContain("not a full review");
    expect(body).toContain("Not fully inspected: `src/payments.py` (unreadable)");
    expect(body).not.toContain("Assessment: PASS");
  });

  it("publishes separate Standards and Spec results with each finding's requirement citation", async () => {
    const taskId = await completedReview({
      report: (id) => {
        const report = failingReport(id);
        report.coverage = { standards: "performed", spec: "performed" };
        report.assessments = {
          standards: { verdict: "FAIL", rationale: "One money rule is broken." },
          spec: { verdict: "FAIL", rationale: "The refund window is missing." },
        };
        report.specification = {
          scope: "Phase 1 refunds.",
          sources: [
            {
              id: "R1",
              kind: "issue",
              url: "https://github.com/acme/web/issues/3",
              status: "retrieved",
              version: {
                retrievedAt: "2026-11-24T10:00:00.000Z",
                sha256: "d".repeat(64),
                bytes: 120,
                truncated: false,
              },
              read: "complete",
              assessment: { use: "applied", detail: "States the phase 1 requirements." },
            },
          ],
        };
        report.findings.push({
          axis: "spec",
          severity: "blocking",
          title: "Refund window not enforced",
          detail: "Refunds after 30 days are accepted.",
          location: { path: "src/payments.py", line: 43 },
          requirement: { source: "R1", quote: "Refunds are allowed within 30 days." },
        });
        return report;
      },
    });
    await settled(taskId);

    const [review] = reviewsOnPr();
    const body = review?.body ?? "";
    expect(body).toContain("### Standards review");
    expect(body).toContain("Result: **FAIL**. One money rule is broken.");
    expect(body).toContain("### Spec review");
    expect(body).toContain("Result: **FAIL**. The refund window is missing.");
    expect(body).toContain("Requirement source R1");
    const spec = review?.comments.find((comment) => comment.line === 43);
    expect(spec?.body).toContain('Requirement R1: "Refunds are allowed within 30 days."');
  });
});

describe("authority to publish", () => {
  it("withholds a review task completed by anyone but the authorized reviewer", async () => {
    const taskId = await completedReview({ as: other });
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause: "authority" });
    expect(records.at(-1)?.reason).toContain("not the authorized reviewer");
  });

  it("ignores a completed task another producer made, writing nothing", async () => {
    const taskId = await completedReview({ producer: other });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(reviewsOnPr()).toEqual([]);
    const { replies, message } = await bridge.thread(taskId, { limit: 100 });
    expect(publicationRecords(replies)).toEqual([]);
    expect(message.labels.publication).toBeUndefined();
    expect(logs).toContainEqual(
      expect.objectContaining({
        outcome: "ignored",
        reason: "not a review task this bridge admitted",
      }),
    );
  });

  it("ignores replies, forged results and labels on a task that is not completed", async () => {
    const { task } = await bridge.tasks.create(CHANNEL, {
      text: formatReviewTaskText(reviewRequest()),
      labels: { kind: "review", repository: WEB.fullName, pr: "12", head: HEAD },
      noSync: true,
    });
    const claim = await reviewer.tasks.claim(task.id, { lease: 300 });
    await reviewer.reply(task.id, `progress: ${JSON.stringify({ schema: REVIEW_RESULT_SCHEMA })}`);
    await other.reply(
      task.id,
      '```review-publication\n{"schema":"access-guild.review-publication/v1","status":"published"}\n```',
    );
    await other.label(task.id, { set: { publication: "pending" } });
    await claim.fail("analysis failed: INCOMPLETE evidence attached");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(reviewsOnPr()).toEqual([]);
    expect(github.calls.filter((call) => call.path.includes("/reviews"))).toEqual([]);
  });

  it("withholds a result naming a report another actor stored, such as an abandoned owner's", async () => {
    const { task } = await bridge.tasks.create(CHANNEL, {
      text: formatReviewTaskText(reviewRequest()),
      labels: { kind: "review", repository: WEB.fullName, pr: "12", head: HEAD },
      noSync: true,
    });
    const bytes = new TextEncoder().encode(JSON.stringify(failingReport(task.id)));
    const file = await other.upload({ data: bytes, name: "review-report.json" });
    const stale = await other.reply(task.id, { text: "stored report", attachments: [file] });
    const claim = await reviewer.tasks.claim(task.id, { lease: 300 });
    await claim.complete(
      formatReviewResult({
        schema: REVIEW_RESULT_SCHEMA,
        attemptId: `review-${task.id}-e1-a1`,
        verdict: "FAIL",
        report: {
          message: stale.id,
          attachment: file.id,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      }),
    );
    const records = await settled(task.id);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause: "authority" });
  });

  it.each([
    [
      "a digest that does not match the attachment",
      {
        result: (result: Record<string, unknown>) => ({
          ...result,
          report: { ...(result.report as object), sha256: "e".repeat(64) },
        }),
      },
      "report",
    ],
    [
      "a report the contract rejects",
      { report: (id: string) => ({ ...failingReport(id), findings: [] }) },
      "report",
    ],
    [
      "a report bound to another head",
      {
        report: (id: string) => {
          const report = failingReport(id);
          report.binding.pullRequest.headSha = NEW_HEAD;
          return report;
        },
      },
      "authority",
    ],
    ["a report bound to another task", { report: () => failingReport("999") }, "authority"],
    ["a result that is not a review result", { result: () => ({ done: true }) }, "report"],
  ] as const)("withholds %s before any GitHub write", async (_name, completion, cause) => {
    const taskId = await completedReview(completion as Completion);
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(github.calls.filter((call) => call.path.includes("/reviews"))).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause });
  });
});

describe("current PR snapshot", () => {
  it("withholds a result whose reviewed head is no longer the PR's head, with the reason", async () => {
    github.updatePullRequest(WEB.fullName, 12, { headSha: NEW_HEAD });
    const taskId = await completedReview();
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause: "stale" });
    expect(records.at(-1)?.reason).toContain(NEW_HEAD);
    const { message } = await bridge.thread(taskId, { limit: 1 });
    expect(message.task?.state).toBe("completed");
    expect(message.labels.publication).toBe("withheld");
  });

  it("withholds a completed task the bridge superseded", async () => {
    const taskId = await completedReview({ labels: { "superseded-by": NEW_HEAD } });
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause: "stale" });
  });

  it("keeps an authorized new attempt at the same head distinct from the earlier review", async () => {
    const first = await completedReview();
    await settled(first);
    const second = await completedReview({ labels: { trigger: "manual" } });
    await settled(second);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(2);
    expect(reviews[0]?.body).toContain(`task=${first} `);
    expect(reviews[1]?.body).toContain(`task=${second} `);
  });
});

describe("delivery", () => {
  it("records failed delivery, keeping the task completed, when the installation cannot write reviews", async () => {
    github.install(77, [WEB.id], { metadata: "read", pull_requests: "read" });
    const taskId = await completedReview();
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "failed", cause: "permission" });
    const { message } = await bridge.thread(taskId, { limit: 1 });
    expect(message.task?.state).toBe("completed");
  });

  it("records failed delivery when the reviewer identity is not configured", async () => {
    settings = { reviewerActor: undefined };
    const taskId = await completedReview();
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "failed", cause: "config" });
    expect(records.at(-1)?.reason).toContain("BOARD_REVIEWER_ACTOR");
  });

  it("mints a publication token that can only write pull request reviews", async () => {
    const taskId = await completedReview();
    await settled(taskId);

    const minted = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    expect(minted.map((call) => call.body)).toEqual([
      { repository_ids: [WEB.id], permissions: { pull_requests: "write" } },
    ]);
    const writes = github.calls.filter((call) => call.method !== "GET");
    expect(writes.map((call) => call.path)).toEqual([
      "/app/installations/77/access_tokens",
      "/repos/acme/web/pulls/12/reviews",
    ]);
    const visible = JSON.stringify([reviewsOnPr(), (await bridge.thread(taskId)).replies]);
    for (const token of github.mintedTokens) expect(visible).not.toContain(token);
  });

  it("keeps every finding in the summary when GitHub refuses the inline placement", async () => {
    let refused = 0;
    github.fault = (call) =>
      call.method === "POST" &&
      call.path.endsWith("/reviews") &&
      ((call.body as { comments?: unknown[] }).comments?.length ?? 0) > 0 &&
      refused++ === 0
        ? 422
        : null;
    const taskId = await completedReview();
    const records = await settled(taskId);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.comments).toEqual([]);
    expect(reviews[0]?.body).toContain("Zero refund accepted");
    expect(reviews[0]?.body).toContain("A zero amount reaches the payment provider.");
    expect(records.at(-1)?.review).toMatchObject({ inlineComments: 0, summaryOnlyFindings: 2 });
  });

  it("finds the review GitHub made when its answer was lost, instead of posting another", async () => {
    let dropped = false;
    github.afterReviewCreated = () => {
      if (!dropped) {
        dropped = true;
        throw new Error("connection lost");
      }
    };
    const taskId = await completedReview();
    const records = await settled(taskId);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({ status: "published", review: { id: reviews[0]?.id } });
  });

  it("does not take a person's review quoting the exact marker as the publication", async () => {
    let taskId = "";
    github.afterPullRequestRead = async () => {
      // Someone copies the publication's marker into a review of their own before it posts.
      const { message } = await bridge.thread(taskId, { limit: 1 });
      const result = JSON.parse(message.task?.result ?? "{}");
      const marker = publicationMarker(taskId, result.attemptId, result.report.sha256);
      github.addReview(WEB.fullName, 12, {
        user: { login: "mallory", type: "User" },
        body: `<!-- ${marker} -->`,
        event: "COMMENT",
        state: "COMMENTED",
        commitId: HEAD,
        comments: [],
      });
    };
    taskId = await completedReview();
    const records = await settled(taskId);

    expect(records.at(-1)?.status).toBe("published");
    const ours = reviewsOnPr().filter((review) => review.user.type === "Bot");
    expect(ours).toHaveLength(1);
    expect(records.at(-1)?.review?.id).toBe(ours[0]?.id);
  });

  it("posts no second review when the same completion is handled again", async () => {
    const taskId = await completedReview();
    const [first] = await settled(taskId);
    const { message } = await bridge.thread(taskId, { limit: 1 });

    const again = await publishCompletedReview(
      {
        taskId,
        epoch: message.task?.epoch ?? 0,
        result: message.task?.result ?? null,
        completedBy: "board:client:reviewer",
      },
      {
        channel: CHANNEL,
        config: () => config(),
        producerActor: async () => (await bridge.me()).actor,
        log: (entry) => logs.push(entry),
        board: team.as(PUBLISHER_PROFILE),
      },
    );

    expect(first).toBeDefined();
    expect(["already-published", "published"]).toContain(again);
    expect(reviewsOnPr()).toHaveLength(1);
  });
});
