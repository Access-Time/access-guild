import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import { claimAs, type HeldTask, heldTask, MINUTE, storedTask } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  addReviewedPullRequest,
  captureLogs,
  changeTask,
  NEW_HEAD,
  PR,
  passTime,
  pullRequestTask,
  REPOSITORY,
  runDue,
} from "../../testing/publications.ts";
import type { TaskSeed } from "../../testing/tasks.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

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

const reactionsOnPr = () => github.reactions(REPOSITORY, PR).map(({ content }) => content);
const reactionCalls = () => github.calls.filter((call) => call.path.includes("/reactions"));

async function claimedOnPr(
  kind: TaskKind = "review",
  seed: Partial<TaskSeed> = {},
  claim: { leaseMs?: number } = {},
): Promise<HeldTask> {
  const held = await heldTask(t, { kind, request: pullRequestTask(kind), ...seed }, claim);
  await runDue(t);
  return held;
}

function startAttempt(held: HeldTask) {
  return t.mutation(api.board.startAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
}

function fail(held: HeldTask) {
  return t.mutation(api.board.fail, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
    reason: "the review could not finish",
    marker: "review-incomplete",
  });
}

const lastAttempt: Partial<TaskSeed> = {
  attempts: 2,
  budget: { counted: 2, maxAttempts: 3, releasedMs: 0 },
};

describe("the reviewing reaction", () => {
  it("puts 👀 on the PR when a review task is claimed the first time", async () => {
    await claimedOnPr();

    expect(reactionsOnPr()).toEqual(["eyes"]);
    expect(github.reviews(REPOSITORY, PR)).toEqual([]);
  });

  it("makes no GitHub call when the task is claimed again after a release", async () => {
    const held = await claimedOnPr();
    await t.mutation(api.board.release, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "pause",
      cause: "paused",
    });
    const calls = reactionCalls().length;

    await claimAs(t, held);
    await runDue(t);

    expect(reactionCalls()).toHaveLength(calls);
    expect(reactionsOnPr()).toEqual(["eyes"]);
  });

  it("puts no reaction on the PR for an explain task", async () => {
    await claimedOnPr("explain");

    expect(reactionCalls()).toEqual([]);
  });
});

describe("withdrawing 👀 when the review task fails", () => {
  it("withdraws 👀 when the reviewer fails the task", async () => {
    const held = await claimedOnPr();

    await fail(held);
    await runDue(t);

    expect((await storedTask(t, held.taskId)).state).toBe("failed");
    expect(reactionsOnPr()).toEqual([]);
  });

  it("withdraws 👀 when a lease expiry fails the task", async () => {
    const held = await claimedOnPr("review", lastAttempt, { leaseMs: MINUTE });
    await startAttempt(held);

    await passTime(t, MINUTE + 1_000);
    await runDue(t);

    expect((await storedTask(t, held.taskId)).state).toBe("failed");
    expect(reactionsOnPr()).toEqual([]);
  });

  it("withdraws 👀 when the execution budget is spent", async () => {
    const held = await claimedOnPr("review", lastAttempt);
    const { attemptId } = await startAttempt(held);

    await t.mutation(api.board.endAttempt, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      attemptId,
      outcome: "transient",
      sessions: [],
    });
    await runDue(t);

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: no attempt left" },
    });
    expect(reactionsOnPr()).toEqual([]);
  });

  it("keeps 👀 when the failed task was superseded: it shows the newer head's review", async () => {
    const held = await claimedOnPr();

    await fail(held);
    await changeTask(t, held.taskId, { supersededBy: { version: NEW_HEAD } });
    await runDue(t);

    expect(reactionsOnPr()).toEqual(["eyes"]);
  });
});
