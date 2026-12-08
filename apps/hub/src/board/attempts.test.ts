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
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

function startAttempt(t: HubTest, held: HeldTask) {
  return t.mutation(api.board.startAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
}

function endAttempt(
  t: HubTest,
  held: HeldTask,
  attemptId: string,
  outcome: "transient" | "released" | "failed" = "transient",
) {
  return t.mutation(api.board.endAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
    attemptId,
    outcome,
    cause: "model API timeout",
    sessions: ["session-1"],
  });
}

function release(t: HubTest, held: HeldTask, cause: "transient" | "paused") {
  return t.mutation(api.board.release, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
    reason: cause === "paused" ? "pause --now" : "model API refused",
    cause,
  });
}

describe("attempts", () => {
  it("names each attempt by kind, task, epoch and a number that counts across epochs", async () => {
    const t = hubTest();
    const first = await heldTask(t, { kind: "explain" });
    const one = await startAttempt(t, first);
    await endAttempt(t, first, one.attemptId);
    const two = await startAttempt(t, first);
    await release(t, first, "transient");
    const second = await claimAs(t, first);

    const three = await startAttempt(t, second);

    expect([one, two, three].map(({ attemptId, n }) => ({ attemptId, n }))).toEqual([
      { attemptId: `explain-${first.taskId}-e1-a1`, n: 1 },
      { attemptId: `explain-${first.taskId}-e1-a2`, n: 2 },
      { attemptId: `explain-${first.taskId}-e2-a3`, n: 3 },
    ]);
    expect(three.budget.counted).toBe(3);
    expect(await storedTask(t, first.taskId)).toMatchObject({ attempts: 3, epoch: 2 });
  });

  it("logs the start and the end of an attempt", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);

    await endAttempt(t, held, attemptId);

    expect(await taskEvents(t, held.taskId)).toEqual([
      expect.objectContaining({ type: "claimed" }),
      {
        type: "attempt-started",
        agent: held.agent,
        epoch: 1,
        data: { attemptId, n: 1 },
      },
      {
        type: "attempt-ended",
        agent: held.agent,
        epoch: 1,
        data: {
          attemptId,
          outcome: "transient",
          cause: "model API timeout",
          sessions: ["session-1"],
        },
      },
    ]);
  });

  it("refuses to end an attempt that is not open", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    await expect(endAttempt(t, held, `review-${held.taskId}-e1-a1`)).rejects.toThrow(/not open/);
  });
});

describe("execution budget", () => {
  it("does not count an attempt ended by a paused release", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);
    await endAttempt(t, held, attemptId, "released");

    await release(t, held, "paused");

    expect((await storedTask(t, held.taskId)).budget.counted).toBe(0);
  });

  it("does not count an attempt still open at a paused release, and ends it", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);

    await release(t, held, "paused");

    expect((await storedTask(t, held.taskId)).budget.counted).toBe(0);
    expect((await taskEvents(t, held.taskId)).slice(-2)).toEqual([
      {
        type: "attempt-ended",
        agent: held.agent,
        epoch: 1,
        data: { attemptId, outcome: "released", cause: "pause --now", sessions: [] },
      },
      {
        type: "released",
        agent: held.agent,
        epoch: 1,
        data: { cause: "paused", reason: "pause --now" },
      },
    ]);
  });

  it("keeps an attempt counted after a transient release", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);
    await endAttempt(t, held, attemptId);

    await release(t, held, "transient");

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "ready",
      budget: { counted: 1 },
    });
  });

  it("keeps a transient attempt counted when a paused release follows it", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);
    await endAttempt(t, held, attemptId);

    await release(t, held, "paused");

    expect((await storedTask(t, held.taskId)).budget.counted).toBe(1);
  });

  it("leaves the time a released task waited out of the deadline", async () => {
    const t = hubTest();
    const first = await heldTask(t, { kind: "review" }, { deadlineMs: 20 * MINUTE });
    vi.setSystemTime(NOW + 5 * MINUTE);
    await release(t, first, "paused");
    vi.setSystemTime(NOW + 65 * MINUTE);

    const second = await claimAs(t, first, { deadlineMs: 20 * MINUTE });
    vi.setSystemTime(NOW + 68 * MINUTE);
    const attempt = await startAttempt(t, second);

    expect(attempt.budget.releasedMs - 60 * MINUTE).toBeGreaterThanOrEqual(0);
    expect(attempt.budget.releasedMs - 60 * MINUTE).toBeLessThan(1_000);
  });

  it("keeps the deadline fixed by the first claim, also for another machine", async () => {
    const t = hubTest();
    const first = await heldTask(t, { kind: "review" }, { deadlineMs: 20 * MINUTE });
    await release(t, first, "transient");
    const desktop = await machineKeyFor(t, "desktop", "reviewer");

    const answer = await t.mutation(api.board.claim, {
      machineKey: desktop.key,
      taskId: first.taskId,
      leaseMs: 5 * MINUTE,
      deadlineMs: 60 * MINUTE,
    });

    const stored = await storedTask(t, first.taskId);
    expect(answer).toMatchObject({ status: "claimed", budget: { deadlineMs: 20 * MINUTE } });
    expect(stored.budget.deadlineMs).toBe(20 * MINUTE);
    expect(stored.budget.startedAt).toBeLessThan(NOW + 1_000);
    expect(stored.claim?.agent).toBe(desktop.agent);
  });

  it("answers budget-spent from startAttempt past the deadline", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" }, { deadlineMs: MINUTE, leaseMs: 30_000 });
    await t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 5 * MINUTE,
    });
    vi.setSystemTime(NOW + MINUTE + 1_000);

    expect(await refusalOf(startAttempt(t, held))).toEqual({
      code: "budget-spent",
      reason: "execution budget spent: the deadline passed",
    });
  });

  it("answers budget-spent from renew past the deadline, and the hub fails the task", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" }, { deadlineMs: MINUTE });
    vi.setSystemTime(NOW + MINUTE + 1_000);

    expect(
      await refusalOf(
        t.mutation(api.board.renew, {
          machineKey: held.machineKey,
          taskId: held.taskId,
          epoch: held.epoch,
          leaseMs: 5 * MINUTE,
        }),
      ),
    ).toEqual({ code: "budget-spent", reason: "execution budget spent: the deadline passed" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "failed",
      failure: {
        reason: "execution budget spent: the deadline passed",
        marker: "review-incomplete",
      },
    });
  });

  it("caps the lease at the deadline", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "explain" }, { deadlineMs: 2 * MINUTE });

    const { until } = await t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 5 * MINUTE,
    });

    const { budget } = await storedTask(t, held.taskId);
    expect(until).toBe((budget.startedAt ?? 0) + 2 * MINUTE);
  });

  it("fails a review task with the review-incomplete marker when its last attempt ends transient", async () => {
    const t = hubTest();
    const held = await heldTask(t, {
      kind: "review",
      attempts: 2,
      budget: { counted: 2, maxAttempts: 3, releasedMs: 0 },
    });
    const { attemptId } = await startAttempt(t, held);

    await endAttempt(t, held, attemptId);

    expect(await storedTask(t, held.taskId)).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: no attempt left", marker: "review-incomplete" },
    });
    expect(await refusalOf(startAttempt(t, held))).toEqual({
      code: "budget-spent",
      reason: "execution budget spent: no attempt left",
    });
    expect((await taskEvents(t, held.taskId)).at(-1)).toEqual({
      type: "failed",
      agent: held.agent,
      epoch: held.epoch,
      data: { reason: "execution budget spent: no attempt left", marker: "review-incomplete" },
    });
  });

  it("fails an explain task with no marker when its last attempt ends transient", async () => {
    const t = hubTest();
    const held = await heldTask(t, {
      kind: "explain",
      attempts: 2,
      budget: { counted: 2, maxAttempts: 3, releasedMs: 0 },
    });
    const { attemptId } = await startAttempt(t, held);

    await endAttempt(t, held, attemptId);

    const stored = await storedTask(t, held.taskId);
    expect(stored.state).toBe("failed");
    expect(stored.failure).toEqual({ reason: "execution budget spent: no attempt left" });
  });

  it("answers budget-spent from startAttempt when no attempt is left", async () => {
    const t = hubTest();
    const held = await heldTask(t, {
      kind: "review",
      attempts: 2,
      budget: { counted: 2, maxAttempts: 3, releasedMs: 0 },
    });
    const { attemptId } = await startAttempt(t, held);
    await endAttempt(t, held, attemptId, "failed");

    expect(await refusalOf(startAttempt(t, held))).toEqual({
      code: "budget-spent",
      reason: "execution budget spent: no attempt left",
    });
  });
});

describe("fail", () => {
  it("ends the task as failed with the reason and ends an open attempt", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const { attemptId } = await startAttempt(t, held);

    await t.mutation(api.board.fail, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "repository refused",
    });

    const stored = await storedTask(t, held.taskId);
    expect(stored).toMatchObject({ state: "failed", failure: { reason: "repository refused" } });
    expect(stored.claim).toBeUndefined();
    expect((await taskEvents(t, held.taskId)).slice(-2)).toEqual([
      {
        type: "attempt-ended",
        agent: held.agent,
        epoch: 1,
        data: { attemptId, outcome: "failed", cause: "repository refused", sessions: [] },
      },
      {
        type: "failed",
        agent: held.agent,
        epoch: 1,
        data: { reason: "repository refused" },
      },
    ]);
  });

  it("keeps the marker the agent gives", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    await t.mutation(api.board.fail, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "deadline passed",
      marker: "review-incomplete",
    });

    expect((await storedTask(t, held.taskId)).failure).toEqual({
      reason: "deadline passed",
      marker: "review-incomplete",
    });
  });
});

describe("release", () => {
  it("returns the task to ready and starts the wait", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    vi.setSystemTime(NOW + MINUTE);

    await release(t, held, "transient");

    const stored = await storedTask(t, held.taskId);
    expect(stored.state).toBe("ready");
    expect(stored.claim).toBeUndefined();
    expect((stored.budget.releasedAt ?? 0) - (NOW + MINUTE)).toBeGreaterThanOrEqual(0);
    expect((await taskEvents(t, held.taskId)).at(-1)).toEqual({
      type: "released",
      agent: held.agent,
      epoch: 1,
      data: { cause: "transient", reason: "model API refused" },
    });
  });

  it("does not log renewals", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    await t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 5 * MINUTE,
    });

    expect((await taskEvents(t, held.taskId)).map(({ type }) => type)).toEqual(["claimed"]);
  });
});
