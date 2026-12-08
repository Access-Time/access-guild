import { createHash } from "node:crypto";
import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { describe, expect, it } from "vitest";
import { api, internal } from "../../convex/_generated/api.js";
import type { Id } from "../../convex/_generated/dataModel.js";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import { seedTask } from "../../testing/tasks.ts";

describe("machine keys", () => {
  it("makes a key of agm_ and 32 random bytes in base64url", async () => {
    const t = hubTest();

    const first = await machineKeyFor(t, "laptop", "reviewer");
    const second = await machineKeyFor(t, "laptop", "reviewer");

    expect(first.key).toMatch(/^agm_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first.key.slice(4), "base64url")).toHaveLength(32);
    expect(second.key).not.toBe(first.key);
    expect(first).toMatchObject({ machine: "laptop", role: "reviewer" });
  });

  it("stores only the SHA-256 hash of the key", async () => {
    const t = hubTest();
    const { agent, key } = await machineKeyFor(t, "laptop", "explainer");

    const rows = await t.run((ctx) => ctx.db.query("agents").collect());

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: agent,
      machine: "laptop",
      role: "explainer",
      status: "active",
      keyHash: createHash("sha256").update(key).digest("hex"),
    });
    expect(JSON.stringify(rows)).not.toContain(key.slice(4));
  });

  it("refuses a machine name that breaks the name rule", async () => {
    const t = hubTest();

    await expect(machineKeyFor(t, "Laptop_1", "reviewer")).rejects.toThrow(
      '"Laptop_1" is not a machine name',
    );
    expect(await t.run((ctx) => ctx.db.query("agents").collect())).toEqual([]);
  });

  it("lists machine keys without a key or a hash", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const explainer = await machineKeyFor(t, "desktop", "explainer");
    await t.mutation(internal.agents.revokeMachineKey, { agent: explainer.agent });

    const listed = await t.query(internal.agents.listMachineKeys, {});

    expect(listed).toEqual([
      {
        agent: reviewer.agent,
        machine: "laptop",
        role: "reviewer",
        status: "active",
        createdAt: expect.any(Number),
      },
      {
        agent: explainer.agent,
        machine: "desktop",
        role: "explainer",
        status: "revoked",
        createdAt: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(listed)).not.toMatch(/agm_|keyHash|[0-9a-f]{64}/);
  });
});

describe("revocation and rotation", () => {
  it("revokes one role's key and leaves the machine's other role working", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const explainer = await machineKeyFor(t, "laptop", "explainer");

    await t.mutation(internal.agents.revokeMachineKey, { agent: reviewer.agent });

    expect(await refusalOf(t.query(api.board.whoami, { machineKey: reviewer.key }))).toEqual({
      code: "key-refused",
      reason: "machine key revoked",
    });
    await expect(t.query(api.board.whoami, { machineKey: explainer.key })).resolves.toEqual({
      machine: "laptop",
      role: "explainer",
    });
  });

  it("rotates a key: both keys work until the old one is revoked", async () => {
    const t = hubTest();
    const old = await machineKeyFor(t, "laptop", "reviewer");
    const rotated = await machineKeyFor(t, "laptop", "reviewer");
    const laptopReviewer = { machine: "laptop", role: "reviewer" };

    await expect(t.query(api.board.whoami, { machineKey: old.key })).resolves.toEqual(
      laptopReviewer,
    );
    await expect(t.query(api.board.whoami, { machineKey: rotated.key })).resolves.toEqual(
      laptopReviewer,
    );

    await t.mutation(internal.agents.revokeMachineKey, { agent: old.agent });

    expect((await refusalOf(t.query(api.board.whoami, { machineKey: old.key }))).code).toBe(
      "key-refused",
    );
    await expect(t.query(api.board.whoami, { machineKey: rotated.key })).resolves.toEqual(
      laptopReviewer,
    );
  });
});

describe("revocation of a key that holds a task", () => {
  const CLAIMED_AT = Date.UTC(2026, 11, 6, 12);

  async function heldTask(t: HubTest, agent: Id<"agents">, kind: TaskKind) {
    const task = await seedTask(t, {
      kind,
      state: "claimed",
      claim: { agent, until: CLAIMED_AT + 300_000, epoch: 2 },
      epoch: 2,
      attempts: 2,
      budget: { counted: 2, maxAttempts: 3, releasedMs: 0, startedAt: CLAIMED_AT },
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("taskEvents", {
        task,
        type: "attempt-started",
        agent,
        epoch: 2,
        at: CLAIMED_AT + 1_000,
        data: { attemptId: `${kind}-${task}-e2-a2`, n: 2 },
      });
    });
    return task;
  }

  it("returns the held task to ready, does not count its attempt and logs the release", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const task = await heldTask(t, reviewer.agent, "review");
    const before = Date.now();

    await t.mutation(internal.agents.revokeMachineKey, { agent: reviewer.agent });

    const released = await t.run((ctx) => ctx.db.get(task));
    expect(released).toMatchObject({
      state: "ready",
      epoch: 2,
      attempts: 2,
      budget: { counted: 1, maxAttempts: 3, releasedMs: 0 },
    });
    expect(released?.claim).toBeUndefined();
    const releasedAt = released?.budget.releasedAt;
    expect(releasedAt).toBeGreaterThanOrEqual(before);
    const events = await t.run((ctx) =>
      ctx.db
        .query("taskEvents")
        .withIndex("by_task", (q) => q.eq("task", task))
        .collect(),
    );
    expect(
      events.map(({ type, agent, epoch, at, data }) => ({ type, agent, epoch, at, data })),
    ).toEqual([
      expect.objectContaining({ type: "attempt-started" }),
      {
        type: "attempt-ended",
        agent: reviewer.agent,
        epoch: 2,
        at: releasedAt,
        data: {
          attemptId: `review-${task}-e2-a2`,
          outcome: "released",
          cause: "machine key revoked",
          sessions: [],
        },
      },
      {
        type: "released",
        agent: reviewer.agent,
        epoch: 2,
        at: releasedAt,
        data: { cause: "machine key revoked" },
      },
    ]);
  });

  it("keeps the counted attempts when the claim has no open attempt", async () => {
    const t = hubTest();
    const explainer = await machineKeyFor(t, "laptop", "explainer");
    const task = await heldTask(t, explainer.agent, "explain");
    await t.run(async (ctx) => {
      await ctx.db.insert("taskEvents", {
        task,
        type: "attempt-ended",
        agent: explainer.agent,
        epoch: 2,
        at: Date.now(),
        data: { attemptId: `explain-${task}-e2-a2`, outcome: "transient", sessions: [] },
      });
    });

    await t.mutation(internal.agents.revokeMachineKey, { agent: explainer.agent });

    const released = await t.run((ctx) => ctx.db.get(task));
    expect(released).toMatchObject({ state: "ready", budget: { counted: 2 } });
  });

  it("leaves tasks that other keys hold", async () => {
    const t = hubTest();
    const old = await machineKeyFor(t, "laptop", "reviewer");
    const rotated = await machineKeyFor(t, "laptop", "reviewer");
    const task = await heldTask(t, rotated.agent, "review");

    await t.mutation(internal.agents.revokeMachineKey, { agent: old.agent });

    const kept = await t.run((ctx) => ctx.db.get(task));
    expect(kept).toMatchObject({ state: "claimed", claim: { agent: rotated.agent, epoch: 2 } });
  });
});
