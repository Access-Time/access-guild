import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import { claimAs, type HeldTask, heldTask, MINUTE, storedTask } from "../../testing/board.ts";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import { seedTask, taskRequest } from "../../testing/tasks.ts";
import type { ClaimAnswer } from "./claims.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const CLAIM = { leaseMs: 5 * MINUTE, deadlineMs: 20 * MINUTE };

function claimTime(answer: ClaimAnswer): number {
  if (answer.status !== "claimed" || answer.budget.startedAt === undefined) {
    throw new Error(`expected a first claim, got ${answer.status}`);
  }
  expect(answer.budget.startedAt - NOW).toBeLessThan(1_000);
  return answer.budget.startedAt;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("next claimable task", () => {
  it("gives a ready task of the key's role's kind, or nothing", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const explainer = await machineKeyFor(t, "laptop", "explainer");
    await seedTask(t, { kind: "review", state: "completed" });
    const review = await seedTask(t, { kind: "review" });

    await expect(t.query(api.board.nextClaimable, { machineKey: reviewer.key })).resolves.toBe(
      review,
    );
    await expect(
      t.query(api.board.nextClaimable, { machineKey: explainer.key }),
    ).resolves.toBeNull();
  });

  it("refuses a key that is not active", async () => {
    const t = hubTest();

    expect(await refusalOf(t.query(api.board.nextClaimable, { machineKey: "" }))).toEqual({
      code: "key-refused",
      reason: "no machine key",
    });
  });
});

describe("claim", () => {
  it("lets only one of two claims win", async () => {
    const t = hubTest();
    const laptop = await machineKeyFor(t, "laptop", "reviewer");
    const desktop = await machineKeyFor(t, "desktop", "reviewer");
    const task = await seedTask(t, { kind: "review" });
    const claim = { taskId: task, ...CLAIM };

    const answers = await Promise.all([
      t.mutation(api.board.claim, { machineKey: laptop.key, ...claim }),
      t.mutation(api.board.claim, { machineKey: desktop.key, ...claim }),
    ]);

    expect(answers.map(({ status }) => status).sort()).toEqual(["already-claimed", "claimed"]);
    const stored = await t.run((ctx) => ctx.db.get(task));
    expect(stored).toMatchObject({ state: "claimed", epoch: 1, claim: { epoch: 1 } });
  });

  it("gives the winner a new epoch, the lease, the request and the budget", async () => {
    const t = hubTest();
    const { agent, key } = await machineKeyFor(t, "laptop", "explainer");
    const task = await seedTask(t, { kind: "explain", epoch: 2, attempts: 3 });

    const answer = await t.mutation(api.board.claim, { machineKey: key, taskId: task, ...CLAIM });

    const stored = await t.run((ctx) => ctx.db.get(task));
    const claimedAt = claimTime(answer);
    expect(answer).toEqual({
      status: "claimed",
      epoch: 3,
      until: claimedAt + 5 * MINUTE,
      request: stored?.request,
      budget: {
        deadlineMs: 20 * MINUTE,
        startedAt: claimedAt,
        counted: 0,
        maxAttempts: 3,
        releasedMs: 0,
      },
      attempts: 3,
    });
    expect(stored?.claim).toEqual({ agent, until: claimedAt + 5 * MINUTE, epoch: 3 });
  });

  it("gives a task admitted with requirement references before the spec", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const request = taskRequest({ kind: "review" });
    const requirements = [{ kind: "link" as const, url: "https://docs.acme.dev/spec.md" }];
    const admittedEarlier = { ...request, subject: { ...request.subject, requirements } };
    const task = await seedTask(t, { kind: "review", request: admittedEarlier });

    const answer = await t.mutation(api.board.claim, { machineKey: key, taskId: task, ...CLAIM });

    expect(answer).toMatchObject({ status: "claimed", request: admittedEarlier });
  });

  it("leases for 300 s when the agent asks for no lease", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const task = await seedTask(t, { kind: "review" });

    const answer = await t.mutation(api.board.claim, {
      machineKey: key,
      taskId: task,
      deadlineMs: 20 * MINUTE,
    });

    expect(answer).toMatchObject({ status: "claimed", until: claimTime(answer) + 300_000 });
  });

  it("answers not-claimable with the state of a task that is not ready", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const completed = await seedTask(t, { kind: "review", state: "completed" });
    const canceled = await seedTask(t, { kind: "review", state: "canceled" });

    await expect(
      t.mutation(api.board.claim, { machineKey: key, taskId: completed, ...CLAIM }),
    ).resolves.toEqual({ status: "not-claimable", state: "completed" });
    await expect(
      t.mutation(api.board.claim, { machineKey: key, taskId: canceled, ...CLAIM }),
    ).resolves.toEqual({ status: "not-claimable", state: "canceled" });
  });

  it("fails a ready review task with no attempt left, with the review-incomplete marker", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const task = await seedTask(t, {
      kind: "review",
      epoch: 3,
      attempts: 3,
      budget: {
        deadlineMs: 20 * MINUTE,
        startedAt: NOW - MINUTE,
        counted: 3,
        maxAttempts: 3,
        releasedMs: 0,
        releasedAt: NOW - 1_000,
      },
    });

    const answer = await t.mutation(api.board.claim, { machineKey: key, taskId: task, ...CLAIM });

    expect(answer).toEqual({ status: "not-claimable", state: "failed" });
    expect(await t.run((ctx) => ctx.db.get(task))).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: no attempt left", marker: "review-incomplete" },
    });
  });

  it("fails a ready explain task released after its deadline, with no marker", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "explainer");
    const task = await seedTask(t, {
      kind: "explain",
      epoch: 1,
      attempts: 1,
      budget: {
        deadlineMs: 10 * MINUTE,
        startedAt: NOW - 30 * MINUTE,
        counted: 1,
        maxAttempts: 3,
        releasedMs: 0,
        releasedAt: NOW - 15 * MINUTE,
      },
    });

    const answer = await t.mutation(api.board.claim, { machineKey: key, taskId: task, ...CLAIM });

    expect(answer).toEqual({ status: "not-claimable", state: "failed" });
    const stored = await t.run((ctx) => ctx.db.get(task));
    expect(stored?.failure).toEqual({ reason: "execution budget spent: the deadline passed" });
  });

  it.each([
    { deadlineMs: MINUTE - 1, leaseMs: 5 * MINUTE },
    { deadlineMs: 120 * MINUTE + 1, leaseMs: 5 * MINUTE },
    { deadlineMs: 20 * MINUTE, leaseMs: 30_000 - 1 },
    { deadlineMs: 20 * MINUTE, leaseMs: 30 * MINUTE + 1 },
  ])("refuses a deadline or a lease out of bounds: %o", async (bounds) => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const task = await seedTask(t, { kind: "review" });

    await expect(
      t.mutation(api.board.claim, { machineKey: key, taskId: task, ...bounds }),
    ).rejects.toThrow(/must be/);
    expect(await t.run((ctx) => ctx.db.get(task))).toMatchObject({ state: "ready", epoch: 0 });
  });

  it("accepts the bounds themselves", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");
    const low = await seedTask(t, { kind: "review" });
    const high = await seedTask(t, { kind: "review" });

    await expect(
      t.mutation(api.board.claim, {
        machineKey: key,
        taskId: low,
        deadlineMs: MINUTE,
        leaseMs: 30_000,
      }),
    ).resolves.toMatchObject({ status: "claimed" });
    await expect(
      t.mutation(api.board.claim, {
        machineKey: key,
        taskId: high,
        deadlineMs: 120 * MINUTE,
        leaseMs: 30 * MINUTE,
      }),
    ).resolves.toMatchObject({ status: "claimed" });
  });
});

const HOLDER_CALLS = {
  startAttempt: (t: HubTest, held: HeldTask) =>
    t.mutation(api.board.startAttempt, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
    }),
  endAttempt: (t: HubTest, held: HeldTask) =>
    t.mutation(api.board.endAttempt, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      attemptId: `review-${held.taskId}-e${held.epoch}-a1`,
      outcome: "transient",
      sessions: [],
    }),
  renew: (t: HubTest, held: HeldTask) =>
    t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 5 * MINUTE,
    }),
  release: (t: HubTest, held: HeldTask) =>
    t.mutation(api.board.release, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "pause --now",
      cause: "paused",
    }),
  fail: (t: HubTest, held: HeldTask) =>
    t.mutation(api.board.fail, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "repository refused",
    }),
};

const holderCalls = Object.entries(HOLDER_CALLS);

describe("renew", () => {
  it("moves the lease on from now", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    vi.setSystemTime(NOW + 2 * MINUTE);

    const answer = await t.mutation(api.board.renew, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      leaseMs: 3 * MINUTE,
    });

    expect(answer.until - (NOW + 5 * MINUTE)).toBeGreaterThanOrEqual(0);
    expect(answer.until - (NOW + 5 * MINUTE)).toBeLessThan(1_000);
    expect((await storedTask(t, held.taskId)).claim?.until).toBe(answer.until);
  });

  it("refuses a lease out of bounds", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    await expect(
      t.mutation(api.board.renew, {
        machineKey: held.machineKey,
        taskId: held.taskId,
        epoch: held.epoch,
        leaseMs: 30 * MINUTE + 1,
      }),
    ).rejects.toThrow(/leaseMs must be/);
  });

  it("answers claim-lost to a wrong epoch", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    expect(await refusalOf(HOLDER_CALLS.renew(t, { ...held, epoch: held.epoch + 1 }))).toEqual({
      code: "claim-lost",
      reason: `epoch ${held.epoch + 1} is not the current epoch`,
    });
  });

  it("answers claim-lost to an old epoch after the task was claimed again", async () => {
    const t = hubTest();
    const first = await heldTask(t, { kind: "review" });
    await HOLDER_CALLS.release(t, first);
    const second = await claimAs(t, first);

    expect(second.epoch).toBe(first.epoch + 1);
    expect(await refusalOf(HOLDER_CALLS.renew(t, first))).toEqual({
      code: "claim-lost",
      reason: `epoch ${first.epoch} is not the current epoch`,
    });
  });

  it("answers claim-lost to another machine key", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const other = await machineKeyFor(t, "desktop", "reviewer");

    expect(await refusalOf(HOLDER_CALLS.renew(t, { ...held, machineKey: other.key }))).toEqual({
      code: "claim-lost",
      reason: "this machine key does not hold the task",
    });
  });

  it("answers claim-lost once the lease ran out", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    vi.setSystemTime(held.until + 1);

    expect(await refusalOf(HOLDER_CALLS.renew(t, held))).toEqual({
      code: "claim-lost",
      reason: "the lease ran out",
    });
  });
});

describe("calls on a held task", () => {
  it.each(holderCalls)("%s answers claim-lost on a canceled task", async (_name, call) => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    await t.run((ctx) => ctx.db.patch(held.taskId, { state: "canceled" }));

    expect(await refusalOf(call(t, held))).toEqual({
      code: "claim-lost",
      reason: "the task was canceled",
    });
  });

  it.each(holderCalls)("%s refuses a key of the other role", async (_name, call) => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const explainer = await machineKeyFor(t, "laptop", "explainer");

    expect(await refusalOf(call(t, { ...held, machineKey: explainer.key }))).toEqual({
      code: "role-refused",
      reason: "the explainer role does not work review tasks",
    });
  });

  it("refuses a claim by a key of the other role", async () => {
    const t = hubTest();
    const explainer = await machineKeyFor(t, "laptop", "explainer");
    const task = await seedTask(t, { kind: "review" });

    expect(
      await refusalOf(
        t.mutation(api.board.claim, { machineKey: explainer.key, taskId: task, ...CLAIM }),
      ),
    ).toEqual({ code: "role-refused", reason: "the explainer role does not work review tasks" });
  });

  it.each(holderCalls)("%s records when the key was seen", async (_name, call) => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    if (_name === "endAttempt") await HOLDER_CALLS.startAttempt(t, held);
    vi.setSystemTime(NOW + MINUTE);

    await call(t, held);

    const agent = await t.run((ctx) => ctx.db.get(held.agent));
    expect((agent?.seenAt ?? 0) - (NOW + MINUTE)).toBeGreaterThanOrEqual(0);
  });

  it("records when a claim saw the key", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    const agent = await t.run((ctx) => ctx.db.get(held.agent));
    expect((agent?.seenAt ?? 0) - NOW).toBeGreaterThanOrEqual(0);
  });
});
