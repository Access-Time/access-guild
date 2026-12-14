import { REVIEW_REPORT_SCHEMA_V1 } from "@access-guild/contracts/review-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api.js";
import { claimAs, type HeldTask, heldTask, storedTask } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import {
  addReviewedPullRequest,
  type CompletedOptions,
  captureLogs,
  changeTask,
  completedTask,
  HEAD,
  INSTALLATION,
  NEW_HEAD,
  PR,
  passTime,
  pullRequestTask,
  REPOSITORY,
  REPOSITORY_ID,
  runDue,
} from "../../testing/publications.ts";
import { failingReviewReport, type ReportBound } from "../../testing/reports.ts";
import { loadPreviousReview } from "./previous-review.ts";
import { REPORT_RETENTION_MS } from "./report-cleanup.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const NEXT_HEAD = "d".repeat(40);

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  captureLogs();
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

const EARLIER_FINDINGS = [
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
    title: "Validation moved out of the shared helper",
    detail: "The old helper validated every money input; this file no longer calls it.",
    location: { path: "src/payments.py", line: 12 },
  },
  {
    id: "E3",
    axis: "standards",
    severity: "note",
    title: "Refund amount logged in full",
    detail: "The amount reaches the debug log.",
    location: { path: "src/payments.py", line: 50 },
  },
];

function moveHead(headSha: string) {
  github.updatePullRequest(REPOSITORY, PR, { headSha });
}

async function deliveredUrl(taskId: HeldTask["taskId"]): Promise<string> {
  const { publication } = await storedTask(t, taskId);
  const delivered = publication?.delivered;
  if (publication?.status !== "published" || delivered === undefined || !("review" in delivered)) {
    throw new Error(`task ${taskId} has no published review`);
  }
  return delivered.review.url;
}

async function publishedReview(options: CompletedOptions = {}) {
  const { taskId } = await completedTask(t, "review", options);
  await runDue(t);
  return { taskId, url: await deliveredUrl(taskId) };
}

function claimedReview(head = NEXT_HEAD) {
  return heldTask(t, { kind: "review", request: pullRequestTask("review", head) });
}

function previousReviewFor(held: HeldTask) {
  return t.action(api.board.previousReview, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
}

describe("Previous review", () => {
  it("is nothing for the first review of a PR", async () => {
    const held = await claimedReview();

    expect(await previousReviewFor(held)).toBeNull();
  });

  it("gives the Earlier findings in report order, the previous head and the review link", async () => {
    const previous = await publishedReview();

    const held = await claimedReview();

    expect(await previousReviewFor(held)).toEqual({
      headSha: HEAD,
      url: previous.url,
      findings: EARLIER_FINDINGS,
    });
    expect(previous.url).toMatch(/^https:\/\/github\.com\/acme\/web\/pull\/12#pullrequestreview-/);
  });

  it("reads a v1 report as a Previous review", async () => {
    const previous = await publishedReview({
      report: (bound: ReportBound) => ({
        ...failingReviewReport(bound),
        schema: REVIEW_REPORT_SCHEMA_V1,
      }),
    });

    const held = await claimedReview();

    expect(await previousReviewFor(held)).toEqual({
      headSha: HEAD,
      url: previous.url,
      findings: EARLIER_FINDINGS,
    });
  });

  it("is the latest published review across heads", async () => {
    await publishedReview();
    moveHead(NEW_HEAD);
    const latest = await publishedReview({ head: NEW_HEAD });

    const held = await claimedReview();

    expect(await previousReviewFor(held)).toMatchObject({ headSha: NEW_HEAD, url: latest.url });
  });

  it("is the latest publication, not the latest task, across automatic and manual triggers", async () => {
    github.fault = (call) =>
      call.method === "POST" && call.path.endsWith("/reviews") ? 503 : null;
    const automatic = await completedTask(t, "review");
    await runDue(t);
    github.fault = null;
    const manual = await publishedReview({ manual: { commentId: 7, sender: "maintainer" } });
    await passTime(t, 30_000);

    const held = await claimedReview(HEAD);

    expect(await previousReviewFor(held)).toMatchObject({
      url: await deliveredUrl(automatic.taskId),
    });
    expect(await deliveredUrl(automatic.taskId)).not.toBe(manual.url);
  });

  it("follows a manual review that was published after an automatic one", async () => {
    await publishedReview();
    const manual = await publishedReview({ manual: { commentId: 7, sender: "maintainer" } });

    const held = await claimedReview(HEAD);

    expect(await previousReviewFor(held)).toMatchObject({ url: manual.url });
  });

  it("stays a published review after a newer head supersedes its task", async () => {
    const previous = await publishedReview();
    await changeTask(t, previous.taskId, { supersededBy: { version: NEXT_HEAD } });

    const held = await claimedReview();

    expect(await previousReviewFor(held)).toMatchObject({ url: previous.url });
  });

  it("never counts a pending, withheld, superseded or failed result", async () => {
    const previous = await publishedReview();

    moveHead(NEW_HEAD);
    await completedTask(t, "review");
    await runDue(t);

    const superseded = await completedTask(t, "review", { head: NEW_HEAD });
    await changeTask(t, superseded.taskId, { supersededBy: { version: NEXT_HEAD } });
    await runDue(t);

    github.install(INSTALLATION, [REPOSITORY_ID], { metadata: "read", contents: "read" });
    await completedTask(t, "review", { head: NEW_HEAD });
    await runDue(t);

    await completedTask(t, "review", { head: NEW_HEAD });

    const statuses = await t.run(async (ctx) =>
      (await ctx.db.query("tasks").collect()).map((task) => task.publication?.status),
    );
    expect(statuses).toEqual(["published", "withheld", "withheld", "failed", "pending"]);

    const held = await claimedReview();

    expect(await previousReviewFor(held)).toMatchObject({ headSha: HEAD, url: previous.url });
  });

  it("is fixed at the first claim and kept after a release and a new claim", async () => {
    const previous = await publishedReview();
    const held = await claimedReview();
    await t.mutation(api.board.release, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "the model API was unavailable",
      cause: "transient",
    });
    await publishedReview({ manual: { commentId: 7, sender: "maintainer" } });

    const again = await claimAs(t, held);

    expect(again.epoch).toBe(2);
    expect(await previousReviewFor(again)).toMatchObject({ url: previous.url });
  });

  it("gives the publisher the same Previous review for the task", async () => {
    const previous = await publishedReview();
    const held = await claimedReview();

    const source = await t.query(internal.board.previousReviewSource, { taskId: held.taskId });
    const answer = await t.run((ctx) =>
      loadPreviousReview(source, (report) => ctx.storage.get(report)),
    );

    expect(answer).toEqual({ headSha: HEAD, url: previous.url, findings: EARLIER_FINDINGS });
  });

  it("keeps its report file through report clean-up", async () => {
    await publishedReview();
    const held = await claimedReview();
    vi.advanceTimersByTime(REPORT_RETENTION_MS + 60_000);

    await t.mutation(internal.board.deleteUnusedReports, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const source = await t.query(internal.board.previousReviewSource, { taskId: held.taskId });
    const answer = await t.run((ctx) =>
      loadPreviousReview(source, (report) => ctx.storage.get(report)),
    );
    expect(answer?.findings).toEqual(EARLIER_FINDINGS);
  });
});

describe("Previous review access", () => {
  it("refuses the explainer role", async () => {
    await publishedReview();
    const held = await heldTask(t, { kind: "explain", request: pullRequestTask("explain") });

    expect(await refusalOf(previousReviewFor(held))).toEqual({
      code: "role-refused",
      reason: "the explainer role gets no Previous review",
    });
  });

  it("refuses a review task that the machine key does not hold", async () => {
    const held = await claimedReview();
    const other = await machineKeyFor(t, "desktop", "reviewer");

    expect(await refusalOf(previousReviewFor({ ...held, machineKey: other.key }))).toEqual({
      code: "claim-lost",
      reason: "this machine key does not hold the task",
    });
  });

  it("refuses an old epoch", async () => {
    const held = await claimedReview();
    await t.mutation(api.board.release, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "the model API was unavailable",
      cause: "transient",
    });
    await claimAs(t, held);

    expect(await refusalOf(previousReviewFor(held))).toEqual({
      code: "claim-lost",
      reason: "epoch 1 is not the current epoch",
    });
  });
});
