import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../../convex/_generated/api.js";
import type { Id } from "../../convex/_generated/dataModel.js";
import { MINUTE, storedTask, taskEvents } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  APP_LOGIN,
  addReviewedPullRequest,
  captureLogs,
  completedTask,
  deliveryRows,
  HEAD,
  PR,
  passTime,
  REPOSITORY,
  runDue,
} from "../../testing/publications.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const SECOND = 1_000;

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

const reviewsOnPr = () => github.reviews(REPOSITORY, PR);
const reviewWrites = () =>
  github.calls.filter((call) => call.method === "POST" && call.path.endsWith("/reviews"));

function startDeliveryElsewhere(taskId: Id<"tasks">, deliveryAttempt = 1) {
  return t.mutation(internal.publications.startDelivery, { taskId, deliveryAttempt });
}

function dropScheduledDeliveries() {
  return t.run(async (ctx) => {
    const scheduled = await ctx.db.system.query("_scheduled_functions").collect();
    for (const job of scheduled) {
      if (job.name.startsWith("publisher:deliver") && job.state.kind === "pending") {
        await ctx.scheduler.cancel(job._id);
      }
    }
  });
}

describe("the lock row", () => {
  it("lets only the run that wrote the lock row deliver the attempt", async () => {
    const { taskId } = await completedTask(t, "review");
    expect((await startDeliveryElsewhere(taskId)).status).toBe("started");

    await runDue(t);

    expect(reviewWrites()).toEqual([]);
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "started", ended: false },
    ]);
    expect(await startDeliveryElsewhere(taskId)).toEqual({
      status: "skipped",
      reason: "another run owns delivery attempt 1",
    });
  });
});

describe("GitHub unavailable", () => {
  it("schedules the next delivery attempt after 30 s, 2 min, 10 min and 30 min, then fails", async () => {
    github.outage = 503;
    const { taskId } = await completedTask(t, "explain");
    await runDue(t);

    expect(await storedTask(t, taskId)).toMatchObject({
      state: "completed",
      publication: {
        status: "pending",
        deliveryAttempts: 1,
        cause: "unavailable",
        reason: "GitHub answered 503",
      },
    });
    expect((await taskEvents(t, taskId)).at(-1)).toEqual({
      type: "delivery-ended",
      epoch: 1,
      data: {
        deliveryAttempt: 1,
        status: "unavailable",
        cause: "unavailable",
        reason: "GitHub answered 503",
      },
    });

    for (const [deliveryAttempt, waitMs] of [
      [2, 30 * SECOND],
      [3, 2 * MINUTE],
      [4, 10 * MINUTE],
      [5, 30 * MINUTE],
    ] as const) {
      await passTime(t, waitMs - 2 * SECOND);
      expect(await deliveryRows(t, taskId)).toHaveLength(deliveryAttempt - 1);
      await passTime(t, 4 * SECOND);
      expect(await deliveryRows(t, taskId)).toHaveLength(deliveryAttempt);
    }

    const task = await storedTask(t, taskId);
    expect(task.publication).toEqual({
      status: "failed",
      deliveryAttempts: 5,
      cause: "unavailable",
      reason: "GitHub answered 503; gave up after 5 delivery attempts",
    });
    expect((await taskEvents(t, taskId)).at(-1)).toEqual({
      type: "publication-failed",
      epoch: 1,
      data: {
        cause: "unavailable",
        reason: "GitHub answered 503; gave up after 5 delivery attempts",
      },
    });
    await passTime(t, 60 * MINUTE);
    expect((await deliveryRows(t, taskId)).map(({ status }) => status)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
    ]);
  });

  it("publishes from the same report when GitHub answers again", async () => {
    github.outage = 503;
    const { taskId } = await completedTask(t, "review");
    await runDue(t);
    github.outage = null;

    await passTime(t, 32 * SECOND);

    expect(reviewsOnPr()).toHaveLength(1);
    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "published",
      deliveryAttempts: 2,
    });
  });
});

describe("the delivery guard", () => {
  it("closes a delivery attempt that never wrote its lock row and schedules the next", async () => {
    const { taskId } = await completedTask(t, "review");
    await dropScheduledDeliveries();

    await passTime(t, 2 * MINUTE + 2 * SECOND);

    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "unavailable", ended: true },
    ]);
    expect((await taskEvents(t, taskId)).at(-1)).toEqual({
      type: "delivery-ended",
      epoch: 1,
      data: {
        deliveryAttempt: 1,
        status: "unavailable",
        cause: "unavailable",
        reason: "delivery attempt 1 did not end within 2 minutes",
      },
    });

    await passTime(t, 32 * SECOND);

    expect(reviewsOnPr()).toHaveLength(1);
    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "published",
      deliveryAttempts: 2,
    });
  });

  it("closes a delivery attempt whose run wrote the lock row and never ended", async () => {
    const { taskId, marker } = await completedTask(t, "review");
    await startDeliveryElsewhere(taskId);
    github.addReview(REPOSITORY, PR, {
      user: { login: APP_LOGIN, type: "Bot" },
      body: `<!-- ${marker} -->`,
      event: "COMMENT",
      state: "COMMENTED",
      commitId: HEAD,
      comments: [],
    });
    await runDue(t);

    await passTime(t, 2 * MINUTE);
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "unavailable", ended: true },
    ]);
    await passTime(t, 32 * SECOND);

    expect(reviewWrites()).toEqual([]);
    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "published",
      deliveryAttempts: 2,
      delivered: { review: { id: reviewsOnPr()[0]?.id } },
    });
    expect((await deliveryRows(t, taskId)).map(({ status }) => status)).toEqual([
      "unavailable",
      "published",
    ]);
  });

  it("does nothing after its delivery attempt ended", async () => {
    const { taskId } = await completedTask(t, "review");
    await runDue(t);
    const task = await storedTask(t, taskId);
    const events = await taskEvents(t, taskId);

    await passTime(t, 2 * MINUTE + 2 * SECOND);

    expect(await storedTask(t, taskId)).toEqual(task);
    expect(await taskEvents(t, taskId)).toEqual(events);
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "published", ended: true },
    ]);
  });
});
