import type { ReviewFinding, ReviewReport } from "@access-guild/contracts/review-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedTask, taskEvents } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  APP_LOGIN,
  addReviewedPullRequest,
  type CompletedOptions,
  captureLogs,
  changeTask,
  completedTask,
  deliveryRows,
  HEAD,
  INSTALLATION,
  NEW_HEAD,
  PR,
  REPOSITORY,
  REPOSITORY_ID,
  runDue,
} from "../../testing/publications.ts";
import { failingReviewReport, type ReportBound } from "../../testing/reports.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

let github: GitHubDouble;
let t: HubTest;
let logs: Record<string, unknown>[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  logs = captureLogs();
  github = gitHubDouble();
  connectGitHubDouble(github);
  addReviewedPullRequest(github);
  t = hubTest();
});

afterEach(() => {
  disconnectGitHubDouble();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const reviewsOnPr = () => github.reviews(REPOSITORY, PR);
const reactionsOnPr = () => github.reactions(REPOSITORY, PR).map(({ content }) => content);
const reviewWrites = () =>
  github.calls.filter((call) => call.method === "POST" && call.path.endsWith("/reviews"));

async function published(options: CompletedOptions = {}) {
  const completed = await completedTask(t, "review", options);
  await runDue(t);
  return { ...completed, task: await storedTask(t, completed.taskId) };
}

const passing = (bound: ReportBound): ReviewReport => ({
  ...failingReviewReport(bound),
  verdict: "PASS",
  confidence: { score: 5, rationale: "Small change, read in full." },
  findings: [],
});

const incomplete = (bound: ReportBound): ReviewReport => ({
  ...failingReviewReport(bound),
  verdict: "INCOMPLETE",
  findings: [],
  inspection: { files: ["AGENTS.md"], gaps: [{ path: "src/payments.py", reason: "unreadable" }] },
  limitations: ["src/payments.py could not be read as text."],
});

function addAppReview(body: string) {
  github.addReview(REPOSITORY, PR, {
    user: { login: APP_LOGIN, type: "Bot" },
    body,
    event: "COMMENT",
    state: "COMMENTED",
    commitId: HEAD,
    comments: [],
  });
}

describe("publishing a completed review task", () => {
  it("posts one COMMENT review on the reviewed commit and records it as delivered", async () => {
    const { taskId, marker } = await completedTask(t, "review");

    await runDue(t);

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    const [review] = reviews;
    expect(review?.event).toBe("COMMENT");
    expect(review?.commitId).toBe(HEAD);
    expect(review?.body).toContain(`<!-- ${marker} -->`);
    expect(review?.body).toContain("## ❌ Failed: Zero refund accepted");
    expect(review?.comments).toEqual([
      expect.objectContaining({ path: "src/payments.py", line: 42, side: "RIGHT" }),
    ]);
    const delivered = {
      review: {
        id: review?.id,
        url: `https://github.com/acme/web/pull/12#pullrequestreview-${review?.id}`,
        commitId: HEAD,
        inlineComments: 1,
        summaryOnlyFindings: 2,
      },
    };
    const task = await storedTask(t, taskId);
    expect(task.state).toBe("completed");
    expect(task.publication).toEqual({ status: "published", deliveryAttempts: 1, delivered });
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "published", ended: true },
    ]);
    expect((await taskEvents(t, taskId)).slice(-3)).toEqual([
      { type: "delivery-started", epoch: 1, data: { deliveryAttempt: 1 } },
      { type: "delivery-ended", epoch: 1, data: { deliveryAttempt: 1, status: "published" } },
      { type: "published", epoch: 1, data: { deliveryAttempt: 1, ...delivered } },
    ]);
  });

  it("publishes a review completed with a v1 review report while reviewers update", async () => {
    const { task } = await published({
      report: (bound) => ({
        ...failingReviewReport(bound),
        schema: "access-guild.review-report/v1",
      }),
    });

    const [review] = reviewsOnPr();
    expect(review?.body).toContain("## ❌ Failed: Zero refund accepted");
    expect(task.publication?.status).toBe("published");
  });

  it("publishes a passing review as an approval", async () => {
    const { task } = await published({ report: passing });

    const [review] = reviewsOnPr();
    expect(review).toMatchObject({ event: "APPROVE", state: "APPROVED", commitId: HEAD });
    expect(review?.body).toContain("## ✅ Approved\n");
    expect(task.publication?.status).toBe("published");
  });

  it("mints tokens that can only write pull requests, and writes only the review and reactions", async () => {
    const { task } = await published();

    const minted = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    expect(minted.length).toBeGreaterThan(0);
    for (const call of minted) {
      expect(call.body).toEqual({
        repository_ids: [REPOSITORY_ID],
        permissions: { pull_requests: "write" },
      });
    }
    const writes = github.calls.filter(
      (call) => call.method !== "GET" && !call.path.endsWith("/access_tokens"),
    );
    expect(reviewWrites()).toHaveLength(1);
    for (const call of writes) {
      expect(call.path).toMatch(
        /^\/repos\/acme\/web\/(pulls\/12\/reviews|issues\/12\/reactions(\/\d+)?)$/,
      );
    }
    const visible = JSON.stringify([task, logs]);
    for (const token of github.mintedTokens) expect(visible).not.toContain(token);
  });

  it("publishes a review with follow-ups as one review with its marker, never replying in or resolving a review thread", async () => {
    await published();
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });
    const before = github.calls.length;

    const { marker, task } = await published({
      head: NEW_HEAD,
      report: (bound) => ({
        ...failingReviewReport(bound),
        findings: [{ ...(failingReviewReport(bound).findings[0] as ReviewFinding), earlier: "E1" }],
        resolved: [{ earlier: "E2", reason: "The shared validator is called again." }],
        withdrawn: [{ earlier: "E3", reason: "The logged value is the refund id." }],
      }),
    });

    const writes = github.calls
      .slice(before)
      .filter((call) => call.method !== "GET" && !call.path.endsWith("/access_tokens"));
    expect(writes.filter((call) => call.path.endsWith("/reviews"))).toHaveLength(1);
    for (const call of writes) {
      expect(call.path).toMatch(
        /^\/repos\/acme\/web\/(pulls\/12\/reviews|issues\/12\/reactions(\/\d+)?)$/,
      );
    }
    const review = reviewsOnPr().at(-1);
    expect(review?.body).toContain(`<!-- ${marker} -->`);
    expect(review?.body).toContain("### Since the previous review");
    expect(task.publication).toMatchObject({ status: "published", deliveryAttempts: 1 });
  });
});

describe("the publication marker", () => {
  it("records a review an earlier run posted as published, without posting again", async () => {
    const completed = await completedTask(t, "review");
    addAppReview(`<!-- ${completed.marker} -->\nposted before a crash`);
    const [earlier] = reviewsOnPr();

    await runDue(t);

    expect(reviewWrites()).toEqual([]);
    expect(reviewsOnPr()).toHaveLength(1);
    expect((await storedTask(t, completed.taskId)).publication).toMatchObject({
      status: "published",
      delivered: { review: { id: earlier?.id } },
    });
  });

  it("does not take a person's review quoting the marker as the publication", async () => {
    const completed = await completedTask(t, "review");
    github.addReview(REPOSITORY, PR, {
      user: { login: "mallory", type: "User" },
      body: `<!-- ${completed.marker} -->`,
      event: "COMMENT",
      state: "COMMENTED",
      commitId: HEAD,
      comments: [],
    });

    await runDue(t);

    const ours = reviewsOnPr().filter((review) => review.user.type === "Bot");
    expect(ours).toHaveLength(1);
    expect((await storedTask(t, completed.taskId)).publication).toMatchObject({
      status: "published",
      delivered: { review: { id: ours[0]?.id } },
    });
  });

  it("finds the review GitHub made when its answer was lost, instead of posting another", async () => {
    let dropped = false;
    github.afterReviewCreated = () => {
      if (!dropped) {
        dropped = true;
        throw new Error("connection lost");
      }
    };

    const { task } = await published();

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    expect(task.publication).toMatchObject({
      status: "published",
      delivered: { review: { id: reviews[0]?.id } },
    });
  });
});

describe("inline comments refused", () => {
  it("falls back to a summary-only review when GitHub refuses the inline comments", async () => {
    let refused = 0;
    github.fault = (call) =>
      call.method === "POST" &&
      call.path.endsWith("/reviews") &&
      ((call.body as { comments?: unknown[] }).comments?.length ?? 0) > 0 &&
      refused++ === 0
        ? 422
        : null;

    const { task } = await published();

    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.comments).toEqual([]);
    expect(reviews[0]?.body).toContain("A zero amount reaches the payment provider.");
    expect(task.publication).toMatchObject({
      status: "published",
      delivered: { review: { inlineComments: 0, summaryOnlyFindings: 3 } },
    });
  });

  it("fails the publication at once when GitHub refuses the summary-only review too", async () => {
    github.fault = (call) =>
      call.method === "POST" && call.path.endsWith("/reviews") ? 422 : null;

    const { taskId, task } = await published();

    expect(reviewsOnPr()).toEqual([]);
    expect(reviewWrites()).toHaveLength(2);
    expect(task.publication).toEqual({
      status: "failed",
      deliveryAttempts: 1,
      cause: "refused",
      reason: "GitHub refused the review twice (422)",
    });
    expect((await taskEvents(t, taskId)).at(-1)).toEqual({
      type: "publication-failed",
      epoch: 1,
      data: { cause: "refused", reason: "GitHub refused the review twice (422)" },
    });
  });
});

describe("earlier approvals of the App", () => {
  it("dismisses the App's earlier approval after it publishes a newer review", async () => {
    await published({ report: passing });
    expect(reviewsOnPr().map((review) => review.state)).toEqual(["APPROVED"]);

    await published({ retry: 1 });

    const [earlier, later] = reviewsOnPr();
    expect(earlier?.state).toBe("DISMISSED");
    expect(earlier?.dismissal).toContain(`Superseded by the review of \`${HEAD.slice(0, 7)}\``);
    expect(later?.state).toBe("COMMENTED");
  });

  it("leaves a person's approval alone", async () => {
    github.addReview(REPOSITORY, PR, {
      user: { login: "alice", type: "User" },
      body: "LGTM",
      event: "APPROVE",
      state: "APPROVED",
      commitId: HEAD,
      comments: [],
    });

    await published();

    expect(reviewsOnPr()[0]?.state).toBe("APPROVED");
  });

  it("still records the publication when GitHub refuses the dismissal", async () => {
    await published({ report: passing });
    github.dismissalFault = 403;

    const { task } = await published({ retry: 1 });

    expect(task.publication?.status).toBe("published");
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-approval-dismissal", outcome: "failed" }),
    );
  });
});

describe("the verdict reaction", () => {
  it.each([
    ["FAIL", undefined, "-1"],
    ["PASS", passing, "+1"],
    ["INCOMPLETE", incomplete, "confused"],
  ] as const)("shows the %s verdict on the PR", async (_verdict, report, reaction) => {
    await published(report === undefined ? {} : { report });

    expect(reactionsOnPr()).toEqual([reaction]);
  });

  it("replaces an earlier verdict reaction instead of adding a second one", async () => {
    await published();
    expect(reactionsOnPr()).toEqual(["-1"]);

    await published({ retry: 1, report: passing });

    expect(reactionsOnPr()).toEqual(["+1"]);
  });

  it("is skipped when a newer review of the App is current", async () => {
    const completed = await completedTask(t, "review");
    addAppReview(`<!-- ${completed.marker} -->`);
    addAppReview("a newer review");

    await runDue(t);

    expect((await storedTask(t, completed.taskId)).publication?.status).toBe("published");
    expect(github.calls.filter((call) => call.path.includes("/reactions"))).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "review-reaction",
        outcome: "ignored",
        reason: "a newer review of the App is on the PR",
      }),
    );
  });

  it("still publishes the review when GitHub refuses the reaction", async () => {
    github.reactionFault = 403;

    const { task } = await published();

    expect(task.publication?.status).toBe("published");
    expect(reactionsOnPr()).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "review-reaction", outcome: "failed" }),
    );
  });
});

describe("withheld reviews", () => {
  it("withholds a review for a repository that is not enabled, before any GitHub call", async () => {
    connectGitHubDouble(github, { GITHUB_ALLOWED_REPOSITORIES: "acme/other" });

    const { task } = await published();

    expect(reviewWrites()).toEqual([]);
    expect(task.publication).toEqual({
      status: "withheld",
      deliveryAttempts: 1,
      cause: "authority",
      reason: "acme/web is not an enabled repository",
    });
  });

  it("withholds a review when the pull request no longer targets the reviewed repository", async () => {
    github.updatePullRequest(REPOSITORY, PR, { baseRepositoryId: 99 });

    const { task } = await published();

    expect(reviewWrites()).toEqual([]);
    expect(task.publication).toMatchObject({ status: "withheld", cause: "authority" });
  });

  it("withholds a review whose report file does not match its recorded sha256", async () => {
    const { taskId } = await completedTask(t, "review");
    await changeTask(t, taskId, { sha256: "e".repeat(64) });

    await runDue(t);

    expect(reviewWrites()).toEqual([]);
    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "withheld",
      cause: "report",
      reason: "the report file does not match its recorded sha256",
    });
  });

  it("withholds a review whose report file is gone", async () => {
    const { taskId } = await completedTask(t, "review");
    await t.run(async (ctx) => {
      const task = await ctx.db.get(taskId);
      if (task?.result) await ctx.storage.delete(task.result.report);
    });

    await runDue(t);

    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "withheld",
      cause: "report",
    });
  });

  it.each([
    ["the task was superseded", "superseded"],
    ["the pull request is closed", "closed"],
    ["the PR head moved", "moved"],
  ] as const)("withholds a stale review when %s", async (_name, change) => {
    const { taskId } = await completedTask(t, "review");
    if (change === "superseded") {
      await changeTask(t, taskId, { supersededBy: { version: NEW_HEAD } });
    }
    if (change === "closed") github.updatePullRequest(REPOSITORY, PR, { state: "closed" });
    if (change === "moved") github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });

    await runDue(t);

    expect(reviewsOnPr()).toEqual([]);
    const task = await storedTask(t, taskId);
    expect(task.state).toBe("completed");
    expect(task.publication).toMatchObject({ status: "withheld", cause: "stale" });
    expect((await taskEvents(t, taskId)).at(-1)).toMatchObject({
      type: "withheld",
      data: { cause: "stale" },
    });
  });
});

describe("failed publications", () => {
  it("fails at once when the installation cannot write pull requests", async () => {
    github.install(INSTALLATION, [REPOSITORY_ID], { metadata: "read", pull_requests: "read" });

    const { taskId, task } = await published();

    expect(reviewsOnPr()).toEqual([]);
    expect(task.state).toBe("completed");
    expect(task.publication).toMatchObject({ status: "failed", cause: "permission" });
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "failed", ended: true },
    ]);
  });

  it("fails at once with the missing setting named", async () => {
    connectGitHubDouble(github, { GITHUB_APP_ID: undefined });

    const { task } = await published();

    expect(task.publication).toEqual({
      status: "failed",
      deliveryAttempts: 1,
      cause: "config",
      reason: "hub misconfigured: GITHUB_APP_ID is not set",
    });
  });
});
