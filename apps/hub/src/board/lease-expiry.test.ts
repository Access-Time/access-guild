import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import {
  claimAs,
  type HeldTask,
  heldTask,
  MINUTE,
  storedTask,
  taskEvents,
} from "../../testing/board.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

async function passTime(t: HubTest, ms: number) {
  vi.advanceTimersByTime(ms);
  await t.finishInProgressScheduledFunctions();
}

function startAttempt(t: HubTest, held: HeldTask) {
  return t.mutation(api.board.startAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
}

describe("lease expiry", () => {
  it("returns the task to ready, keeps the lost attempt counted and logs it", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" }, { leaseMs: MINUTE });
    const { attemptId } = await startAttempt(t, held);

    await passTime(t, MINUTE + 1_000);

    const stored = await storedTask(t, held.taskId);
    expect(stored).toMatchObject({ state: "ready", epoch: 1, budget: { counted: 1 } });
    expect(stored.claim).toBeUndefined();
    expect(stored.budget.releasedAt).toBeGreaterThanOrEqual(held.until);
    expect((await taskEvents(t, held.taskId)).slice(-2)).toEqual([
      {
        type: "lease-expired",
        agent: held.agent,
        epoch: 1,
        data: { until: held.until },
      },
      {
        type: "attempt-ended",
        agent: held.agent,
        epoch: 1,
        data: { attemptId, outcome: "lost", cause: "lease expired", sessions: [] },
      },
    ]);
  });

  it("fails a review task with the review-incomplete marker when no attempt is left", async () => {
    const t = hubTest();
    const held = await heldTask(
      t,
      { kind: "review", attempts: 2, budget: { counted: 2, maxAttempts: 3, releasedMs: 0 } },
      { leaseMs: MINUTE },
    );
    await startAttempt(t, held);

    await passTime(t, MINUTE + 1_000);

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: no attempt left", marker: "review-incomplete" },
    });
    expect((await taskEvents(t, held.taskId)).map(({ type }) => type)).toEqual([
      "claimed",
      "attempt-started",
      "lease-expired",
      "attempt-ended",
      "failed",
    ]);
  });

  it("fails an explain task with no marker at its deadline", async () => {
    const t = hubTest();
    const held = await heldTask(
      t,
      { kind: "explain" },
      { leaseMs: 5 * MINUTE, deadlineMs: MINUTE },
    );

    await passTime(t, MINUTE + 1_000);

    const stored = await storedTask(t, held.taskId);
    expect(stored.state).toBe("failed");
    expect(stored.failure).toEqual({ reason: "execution budget spent: the deadline passed" });
  });

  it("names the deadline as the cause when the lease ends at the deadline", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" }, { leaseMs: 5 * MINUTE, deadlineMs: MINUTE });
    const { attemptId } = await startAttempt(t, held);

    await passTime(t, MINUTE + 1_000);

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "failed",
      failure: {
        reason: "execution budget spent: the deadline passed",
        marker: "review-incomplete",
      },
    });
    expect((await taskEvents(t, held.taskId)).slice(-3)).toEqual([
      { type: "lease-expired", agent: held.agent, epoch: 1, data: { until: held.until } },
      {
        type: "attempt-ended",
        agent: held.agent,
        epoch: 1,
        data: { attemptId, outcome: "lost", cause: "the deadline passed", sessions: [] },
      },
      {
        type: "failed",
        agent: held.agent,
        epoch: 1,
        data: {
          reason: "execution budget spent: the deadline passed",
          marker: "review-incomplete",
        },
      },
    ]);
  });

  it("does nothing for a renewed lease", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" }, { leaseMs: MINUTE });
    vi.setSystemTime(NOW + 30_000);
    await t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 5 * MINUTE,
    });

    await passTime(t, 31_000);

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "claimed",
      claim: { epoch: 1 },
    });
    expect((await taskEvents(t, held.taskId)).map(({ type }) => type)).toEqual(["claimed"]);
  });

  it("does nothing for an old epoch", async () => {
    const t = hubTest();
    const first = await heldTask(t, { kind: "review" }, { leaseMs: MINUTE });
    await t.mutation(api.board.release, {
      machineKey: first.machineKey,
      taskId: first.taskId,
      epoch: first.epoch,
      reason: "pause --now",
      cause: "paused",
    });
    const second = await claimAs(t, first, { leaseMs: 10 * MINUTE });

    await passTime(t, MINUTE + 1_000);

    expect(await storedTask(t, first.taskId)).toMatchObject({
      state: "claimed",
      claim: { epoch: second.epoch },
    });
  });
});
