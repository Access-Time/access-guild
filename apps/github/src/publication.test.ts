import { createHash } from "node:crypto";
import { formatReviewTaskText } from "@access-guild/contracts";
import { formatReviewResult, REVIEW_RESULT_SCHEMA } from "@access-guild/contracts/review-report";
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
import { APP_SLUG, type GitHubDouble, startGitHubDouble } from "./test-support/github-double.ts";
import {
  addReviewedPullRequest,
  bridgeConfig,
  CHANNEL,
  type Completion as CompletionOptions,
  completedReview as completed,
  failingReport,
  HEAD,
  NEW_HEAD,
  reviewRequest,
  WEB,
} from "./test-support/review-results.ts";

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
  addReviewedPullRequest(github);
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
  return bridgeConfig(github, settings);
}

type Completion = Partial<CompletionOptions>;

/** A review task the bridge admitted, reviewed and completed with an accepted report on Board. */
function completedReview(options: Completion = {}): Promise<string> {
  return completed({ producer: bridge, as: reviewer, ...options });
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
const reactionsOnPr = () => github.reactions(WEB.fullName, 12).map((reaction) => reaction.content);

/** Waits until no reaction call is in flight: reactions follow claims and publications. */
async function reactionsSettle(timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen = -1;
  while (Date.now() < deadline) {
    const count = github.calls.filter((call) => call.path.includes("/reactions")).length;
    if (count === seen) return;
    seen = count;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Waits until the PR's reactions are what the test expects, or the timeout passes. */
async function reactionsBecome(expected: string[], timeoutMs = 5_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const now = reactionsOnPr();
    if (JSON.stringify(now) === JSON.stringify(expected) || Date.now() > deadline) return now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("publishing an accepted review result to GitHub", () => {
  it("publishes a defect-finding report as one COMMENT review on the reviewed commit and records its publication record on Board", async () => {
    const taskId = await completedReview();
    const records = await settled(taskId);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    const [review] = reviews;
    expect(review?.event).toBe("COMMENT");
    expect(review?.commitId).toBe(HEAD);
    expect(review?.body).toContain("## ❌ Failed: Zero refund accepted");
    expect(review?.body).toContain("### Confidence 4/5");
    expect(review?.body).toContain("### Issues");
    expect(review?.body).toContain("<details><summary>Evidence and limitations</summary>");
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

  it("keeps a finding in a file beyond the changed files GitHub lists in the summary, without calling it unchanged", async () => {
    // GitHub lists at most 3000 changed files of a PR; this PR changes more.
    const listed = Array.from({ length: 3000 }, (_, n) => ({
      filename: `generated/file-${n}.ts`,
      patch: "@@ -1 +1 @@\n-old\n+new",
    }));
    github.updatePullRequest(WEB.fullName, 12, {
      files: [...listed, { filename: "src/payments.py", patch: "@@ -1 +1 @@\n-a\n+b" }],
    });
    const taskId = await completedReview();
    await settled(taskId, 15_000);

    const [review] = reviewsOnPr();
    const body = review?.body ?? "";
    expect(body).not.toContain("is not a changed file of the PR");
    expect(body).toContain(
      "src/payments.py is not among the 3000 changed files GitHub lists for the PR",
    );
    expect(review?.comments).toEqual([]);
  }, 20_000);

  it("shortens an oversized review by its findings, keeping the headline, confidence, spec line and limitations", async () => {
    const taskId = await completedReview({
      report: (id) => {
        const report = failingReport(id);
        report.explanation = `Explains the change. ${"e".repeat(3900)}`;
        report.findings = Array.from({ length: 200 }, (_, n) => ({
          axis: "standards" as const,
          severity: n === 0 ? ("blocking" as const) : ("note" as const),
          title: `Long finding ${n}`,
          detail: `Finding ${n}: ${"d".repeat(3900)}`,
          location: { path: "src/payments.py", line: 12 },
        }));
        report.limitations = [
          "Static inspection only: no project checks were run.",
          "Generated files were skipped.",
        ];
        return report;
      },
    });
    const records = await settled(taskId);

    const [review] = reviewsOnPr();
    const body = review?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(60_000);
    const published = records.find((record) => record.status === "published");
    expect(body).toContain(`<!-- ${published?.marker} -->`);
    expect(body).toContain("## ❌ Failed: Long finding 0");
    expect(body).toContain("### Confidence 4/5");
    expect(body).toContain("_No linked spec: general review._");
    expect(body).toContain("- Static inspection only: no project checks were run.");
    expect(body).toContain("- Generated files were skipped.");
    expect(body).toContain("Long finding 0");
    expect(body).not.toContain("Long finding 199");
    expect(body).toContain(`full report is attached to Board task ${taskId}`);
    expect(published?.review).toMatchObject({ inlineComments: 0, summaryOnlyFindings: 200 });
  });

  it("publishes a passing general review as an approval, disclosing that no specification was available", async () => {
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
    expect(review).toMatchObject({ event: "APPROVE", state: "APPROVED", commitId: HEAD });
    expect(review?.comments).toEqual([]);
    expect(review?.body).toContain("## ✅ Approved\n");
    expect(review?.body).toContain("_No linked spec: general review._");
    expect(review?.body).not.toContain("### Issues");
    const [record] = (await settled(taskId)).filter((entry) => entry.status === "published");
    expect(record?.review?.commitId).toBe(HEAD);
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
    expect(body).toContain("## ⚠️ Incomplete: `src/payments.py` could not be fully read");
    expect(body).toContain("Not fully inspected: `src/payments.py` (unreadable)");
    expect(body).not.toContain("Approved");
  });

  it("lists Standards and Spec issues together by axis, with the Spec result and each requirement citation", async () => {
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
    expect(body).toContain("## ❌ Failed: 2 blocking issues");
    expect(body).toContain("**[blocking · standards]** Zero refund accepted");
    expect(body).toContain("**[blocking · spec]** Refund window not enforced");
    expect(body).toContain("_Spec review: **FAIL**. The refund window is missing._");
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
    [
      "a report bound to another repository",
      {
        report: (id: string) => {
          const report = failingReport(id);
          report.binding.repository = { id: 2002, fullName: "acme/api" };
          return report;
        },
      },
      "authority",
    ],
    [
      "a report bound to another pull request",
      {
        report: (id: string) => {
          const report = failingReport(id);
          report.binding.pullRequest.number = 13;
          return report;
        },
      },
      "authority",
    ],
    ["a result that is not a review result", { result: () => ({ done: true }) }, "report"],
  ] as const)("withholds %s before any GitHub write", async (_name, completion, cause) => {
    const taskId = await completedReview(completion as Completion);
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(github.calls.filter((call) => call.path.includes("/reviews"))).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause });
  });
});

describe("enabled repositories", () => {
  it("withholds a result for a repository that is not enabled, before any GitHub write", async () => {
    settings = { allowedRepositories: ["acme/other"] };
    const taskId = await completedReview();
    const records = await settled(taskId);

    expect(reviewsOnPr()).toEqual([]);
    expect(github.calls.filter((call) => call.path.includes("/reviews"))).toEqual([]);
    expect(records.at(-1)).toMatchObject({ status: "withheld", cause: "authority" });
    expect(records.at(-1)?.reason).toContain("acme/web is not an enabled repository");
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

  it("mints tokens that can only write pull requests, and writes only the review and reactions", async () => {
    const taskId = await completedReview();
    await settled(taskId);
    await reactionsSettle();

    const minted = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    expect(minted.length).toBeGreaterThan(0);
    for (const call of minted) {
      expect(call.body).toEqual({
        repository_ids: [WEB.id],
        permissions: { pull_requests: "write" },
      });
    }
    const writes = github.calls.filter(
      (call) => call.method !== "GET" && !call.path.endsWith("/access_tokens"),
    );
    expect(writes.filter((call) => call.path === "/repos/acme/web/pulls/12/reviews")).toHaveLength(
      1,
    );
    for (const call of writes) {
      expect(call.path).toMatch(
        /^\/repos\/acme\/web\/(pulls\/12\/reviews|issues\/12\/reactions(\/\d+)?)$/,
      );
    }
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

describe("showing review progress as PR reactions", () => {
  const openTask = async (producer: Board) =>
    (
      await producer.tasks.create(CHANNEL, {
        text: formatReviewTaskText(reviewRequest()),
        labels: { kind: "review", repository: WEB.fullName, pr: "12", head: HEAD },
        noSync: true,
      })
    ).task.id;

  it("puts 👀 on the PR when the reviewer claims its review task", async () => {
    const taskId = await openTask(bridge);
    await reviewer.tasks.claim(taskId, { lease: 300 });

    expect(await reactionsBecome(["eyes"])).toEqual(["eyes"]);
    expect(reviewsOnPr()).toEqual([]);
  });

  it("keeps 👀 through a release and makes no GitHub call when the task is claimed again", async () => {
    const taskId = await openTask(bridge);
    const first = await reviewer.tasks.claim(taskId, { lease: 300 });
    expect(await reactionsBecome(["eyes"])).toEqual(["eyes"]);
    await reactionsSettle();
    await first.release();
    const calls = github.calls.length;

    await reviewer.tasks.claim(taskId, { lease: 300 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(reactionsOnPr()).toEqual(["eyes"]);
    expect(github.calls.length).toBe(calls);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "review-reaction",
        outcome: "ignored",
        taskId,
        reason: expect.stringContaining("claim 2"),
      }),
    );
  });

  it("takes 👀 off the PR when the review task fails", async () => {
    const taskId = await openTask(bridge);
    const claim = await reviewer.tasks.claim(taskId, { lease: 300 });
    expect(await reactionsBecome(["eyes"])).toEqual(["eyes"]);
    await reactionsSettle();

    await claim.fail("review attempts exhausted");

    expect(await reactionsBecome([])).toEqual([]);
    expect(reviewsOnPr()).toEqual([]);
  });

  it("leaves 👀 alone when a superseded task fails: it shows the newer head's review", async () => {
    const taskId = await openTask(bridge);
    const claim = await reviewer.tasks.claim(taskId, { lease: 300 });
    expect(await reactionsBecome(["eyes"])).toEqual(["eyes"]);
    await reactionsSettle();
    await bridge.label(taskId, { set: { "superseded-by": NEW_HEAD } });

    await claim.fail("review attempts exhausted");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(reactionsOnPr()).toEqual(["eyes"]);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-reaction", outcome: "ignored", taskId }),
    );
  });

  it("puts no reaction on the PR of a task another producer made", async () => {
    const taskId = await openTask(other);
    await reviewer.tasks.claim(taskId, { lease: 300 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(reactionsOnPr()).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-reaction", outcome: "ignored", taskId }),
    );
  });

  it.each([
    ["FAIL", "-1"],
    ["INCOMPLETE", "confused"],
    ["PASS", "+1"],
  ] as const)(
    "replaces 👀 with the %s verdict's reaction once the review is published",
    async (verdict, reaction) => {
      const taskId = await completedReview({
        report: (id) => ({
          ...failingReport(id),
          verdict,
          ...(verdict === "FAIL" ? {} : { findings: [] }),
          ...(verdict === "INCOMPLETE"
            ? {
                inspection: {
                  files: ["AGENTS.md"],
                  gaps: [{ path: "src/payments.py", reason: "unreadable" }],
                },
              }
            : {}),
        }),
      });
      await settled(taskId);

      expect(await reactionsBecome([reaction])).toEqual([reaction]);
    },
  );

  it("still publishes the review when GitHub refuses the reactions", async () => {
    github.reactionFault = 403;
    const taskId = await completedReview();
    const records = await settled(taskId);

    expect(records.map((record) => record.status)).toContain("published");
    expect(reviewsOnPr()).toHaveLength(1);
    expect(reactionsOnPr()).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "review-reaction",
        reaction: "-1",
        outcome: "failed",
        taskId,
      }),
    );
  });
});

describe("the review layout and the walkthrough comment", () => {
  const walkthrough = {
    changed: "Adds a refund path to payments.",
    works:
      "```mermaid\nflowchart LR\n  Refund --> Provider\n```\nThe refund calls the provider. Ask @octocat <img src=x>.",
    risks: "Zero refunds are not validated.",
  };
  const explained = (overrides: Record<string, unknown> = {}) =>
    completedReview({
      report: (id) => ({
        ...failingReport(id),
        summary: "A zero refund reaches the payment provider.",
        walkthrough,
        externalEvidence: [
          { kind: "ci", source: "GitHub check runs for the head commit", summary: "2 passed" },
        ],
        ...overrides,
      }),
    });
  const commentsOnPr = () => github.issueComments(WEB.fullName, 12);

  it("shows the review's summary under the confidence", async () => {
    await settled(await explained());

    expect(reviewsOnPr()[0]?.body).toContain(
      "### Confidence 4/5\n<sub>A zero refund reaches the payment provider.</sub>",
    );
  });

  it("names the one note of an approval in its headline", async () => {
    await settled(
      await completedReview({
        report: (id) => ({
          ...failingReport(id),
          verdict: "PASS",
          findings: [
            { ...failingReport(id).findings[0], severity: "note", title: "Name the limit" },
          ],
        }),
      }),
    );

    expect(reviewsOnPr()[0]?.body).toContain("## ✅ Approved, with notes: Name the limit");
  });

  it("posts the explainer's walkthrough as its own comment before the review", async () => {
    await settled(await explained());

    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    const [comment] = comments;
    expect(comment?.login).toBe(`${APP_SLUG}[bot]`);
    expect(comment?.body).toContain("### 🧭 What this PR does");
    expect(comment?.body).toContain("#### What changed and why\n\nAdds a refund path to payments.");
    expect(comment?.body).toContain("```mermaid\nflowchart LR\n  Refund --> Provider\n```");
    expect(comment?.body).toContain(
      "#### Evidence\n\n- CI (not run by the agents), GitHub check runs for the head commit: 2 passed",
    );
    expect(comment?.body).toContain("#### Risks and follow-up\n\nZero refunds are not validated.");
    expect(reviewsOnPr()[0]?.body).not.toContain("What changed");
    const order = github.calls
      .filter((call) => call.method === "POST" && !call.path.endsWith("/access_tokens"))
      .map((call) => call.path)
      .filter((path) => !path.includes("/reactions"));
    expect(order).toEqual([
      "/repos/acme/web/issues/12/comments",
      "/repos/acme/web/pulls/12/reviews",
    ]);
  });

  it("neither mentions anyone nor renders HTML the model wrote", async () => {
    await settled(await explained());

    const body = commentsOnPr()[0]?.body ?? "";
    expect(body).not.toMatch(/(^|[^\w])@octocat/);
    expect(body).toContain("@\u200boctocat");
    expect(body).toContain("&lt;img src=x>");
  });

  it("keeps one walkthrough comment per PR, updated for each new head", async () => {
    await settled(await explained());
    await settled(await explained({ walkthrough: { ...walkthrough, changed: "Second head." } }));

    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.edits).toBe(1);
    expect(comments[0]?.body).toContain("Second head.");
  });

  it("does not take a person's comment quoting the walkthrough marker as the walkthrough", async () => {
    github.addIssueComment(WEB.fullName, 12, {
      login: "mallory",
      body: "<!-- access-guild:pr-walkthrough repository=acme/web pr=12 -->",
    });
    await settled(await explained());

    const comments = commentsOnPr();
    expect(comments).toHaveLength(2);
    expect(comments[0]?.edits).toBe(0);
  });

  it("posts no walkthrough comment when the report carries none", async () => {
    await settled(await completedReview());

    expect(commentsOnPr()).toEqual([]);
    expect(reviewsOnPr()).toHaveLength(1);
  });

  it("still publishes the review when GitHub refuses the walkthrough comment", async () => {
    github.issueCommentFault = 403;
    const records = await settled(await explained());

    expect(records.map((record) => record.status)).toContain("published");
    expect(reviewsOnPr()).toHaveLength(1);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-walkthrough", outcome: "failed" }),
    );
  });
});

describe("model-written text on the PR", () => {
  const reviewWith = (finding: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
    completedReview({
      report: (id) => {
        const report = failingReport(id);
        return { ...report, findings: [{ ...report.findings[0], ...finding }], ...overrides };
      },
    });
  const inlineComment = () => reviewsOnPr()[0]?.comments[0]?.body ?? "";

  it("does not let an entity spell a mention or a tag", async () => {
    await settled(await reviewWith({ detail: "Ask &#64;octocat or &commat;octocat &lt;b>" }));

    expect(inlineComment()).toContain("Ask &amp;#64;octocat or &amp;commat;octocat &amp;lt;b>");
  });

  it("keeps code spans as written and shows a lone backtick as text", async () => {
    await settled(
      await reviewWith({ detail: "Call `notify(@octocat)` here, not ` <img src=x> @a" }),
    );

    expect(inlineComment()).toContain("Call `notify(@octocat)` here, not &#96; &lt;img src=x> @​a");
  });

  it("does not let an unclosed fence swallow the rest of the review", async () => {
    await settled(
      await reviewWith(
        { location: undefined, detail: "```\n@octocat" },
        { limitations: ["After."] },
      ),
    );

    const body = reviewsOnPr()[0]?.body ?? "";
    expect(body).toContain("  &#96;&#96;&#96;\n  @​octocat");
    expect(body).toContain("- After.");
  });

  it("keeps a closed fence as written", async () => {
    await settled(await reviewWith({ detail: "Like this:\n```ts\nnotify(@octocat) < 1\n```" }));

    expect(inlineComment()).toContain("```ts\nnotify(@octocat) < 1\n```");
  });

  it("keeps a model-written title on its headline", async () => {
    await settled(await reviewWith({ title: "Zero refund\n## Approved" }));

    expect(reviewsOnPr()[0]?.body).toContain("## ❌ Failed: Zero refund ## Approved\n");
  });

  it("cuts a long comment before escaping, so no code span is split open", async () => {
    // 4000 characters (the contract's limit) whose lone backticks escape to over 16,000.
    await settled(await reviewWith({ detail: "`".repeat(3_100) + " `<b>`".repeat(150) }));

    const body = inlineComment();
    expect(body.length).toBeLessThanOrEqual(16_000);
    expect(body).toContain("…");
    expect(body).toContain("`<b>`");
    expect(body.replaceAll("`<b>`", "")).not.toContain("<");
  });
});

describe("one review state on the PR across heads", () => {
  const passing = (id: string) => ({
    ...failingReport(id),
    verdict: "PASS" as const,
    findings: [],
  });

  it("replaces an earlier verdict reaction instead of adding a second one", async () => {
    await settled(await completedReview());
    expect(await reactionsBecome(["-1"])).toEqual(["-1"]);

    await settled(await completedReview({ report: passing }));

    expect(await reactionsBecome(["+1"])).toEqual(["+1"]);
  });

  it("dismisses the App's earlier approval when it publishes a newer review", async () => {
    await settled(await completedReview({ report: passing }));
    expect(reviewsOnPr().map((review) => review.state)).toEqual(["APPROVED"]);

    await settled(await completedReview());

    const [earlier, later] = reviewsOnPr();
    expect(earlier?.state).toBe("DISMISSED");
    expect(earlier?.dismissal).toContain(`Superseded by the review of \`${HEAD.slice(0, 7)}\``);
    expect(later?.state).toBe("COMMENTED");
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-approval-dismissal", outcome: "dismissed" }),
    );
  });

  it("leaves a person's approval alone", async () => {
    github.addReview(WEB.fullName, 12, {
      user: { login: "alice", type: "User" },
      body: "LGTM",
      event: "APPROVE",
      state: "APPROVED",
      commitId: HEAD,
      comments: [],
    });
    await settled(await completedReview());

    expect(reviewsOnPr()[0]?.state).toBe("APPROVED");
  });

  it("still records the publication when GitHub refuses the dismissal", async () => {
    await settled(await completedReview({ report: passing }));
    github.dismissalFault = 403;
    const records = await settled(await completedReview());

    expect(records.map((record) => record.status)).toContain("published");
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-approval-dismissal", outcome: "failed" }),
    );
  });
});
