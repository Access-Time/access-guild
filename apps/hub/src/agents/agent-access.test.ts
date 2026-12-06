import { describe, expect, it } from "vitest";
import { api, internal } from "../../convex/_generated/api.js";
import type { Id } from "../../convex/_generated/dataModel.js";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import { seedTask } from "../../testing/tasks.ts";
import { checkAgentAccess, checkTaskRole, recordAgentAccess } from "./agent-access.ts";

function taskAccess(t: HubTest, machineKey: string, taskId: Id<"tasks">) {
  return t.run(async (ctx) => {
    const agent = await checkAgentAccess(ctx.db, machineKey);
    const task = await ctx.db.get(taskId);
    if (task === null) throw new Error("no task");
    checkTaskRole(agent, task.kind);
    return agent.id;
  });
}

describe("agent access", () => {
  it("tells an agent its machine name and role from its machine key", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");

    await expect(t.query(api.board.whoami, { machineKey: key })).resolves.toEqual({
      machine: "laptop",
      role: "reviewer",
    });
  });

  it("refuses a missing machine key", async () => {
    const t = hubTest();

    expect(await refusalOf(t.query(api.board.whoami, { machineKey: "" }))).toEqual({
      code: "key-refused",
      reason: "no machine key",
    });
  });

  it("refuses an unknown machine key", async () => {
    const t = hubTest();
    await machineKeyFor(t, "laptop", "reviewer");

    expect(
      await refusalOf(t.query(api.board.whoami, { machineKey: `agm_${"A".repeat(43)}` })),
    ).toEqual({ code: "key-refused", reason: "unknown machine key" });
  });

  it("refuses a revoked machine key", async () => {
    const t = hubTest();
    const { agent, key } = await machineKeyFor(t, "laptop", "reviewer");

    await t.mutation(internal.agents.revokeMachineKey, { agent });

    expect(await refusalOf(t.query(api.board.whoami, { machineKey: key }))).toEqual({
      code: "key-refused",
      reason: "machine key revoked",
    });
  });
});

describe("role per kind", () => {
  it("lets a reviewer key work review tasks and an explainer key work explain tasks", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const explainer = await machineKeyFor(t, "laptop", "explainer");
    const review = await seedTask(t, { kind: "review" });
    const explain = await seedTask(t, { kind: "explain" });

    await expect(taskAccess(t, reviewer.key, review)).resolves.toBe(reviewer.agent);
    await expect(taskAccess(t, explainer.key, explain)).resolves.toBe(explainer.agent);
  });

  it("refuses a key whose role does not work the task's kind", async () => {
    const t = hubTest();
    const reviewer = await machineKeyFor(t, "laptop", "reviewer");
    const explainer = await machineKeyFor(t, "laptop", "explainer");
    const review = await seedTask(t, { kind: "review" });
    const explain = await seedTask(t, { kind: "explain" });

    expect(await refusalOf(taskAccess(t, reviewer.key, explain))).toEqual({
      code: "role-refused",
      reason: "the reviewer role does not work explain tasks",
    });
    expect(await refusalOf(taskAccess(t, explainer.key, review))).toEqual({
      code: "role-refused",
      reason: "the explainer role does not work review tasks",
    });
  });
});

describe("seen at", () => {
  it("records when a mutation used the key, and never from a query", async () => {
    const t = hubTest();
    const { key } = await machineKeyFor(t, "laptop", "reviewer");

    await t.query(api.board.whoami, { machineKey: key });
    const afterQuery = await t.query(internal.agents.listMachineKeys, {});
    await t.run((ctx) => recordAgentAccess(ctx.db, key, 1_700_000_000_000));
    const afterMutation = await t.query(internal.agents.listMachineKeys, {});

    expect(afterQuery[0]?.seenAt).toBeUndefined();
    expect(afterMutation[0]?.seenAt).toBe(1_700_000_000_000);
  });

  it("refuses a revoked key in a mutation without recording it as seen", async () => {
    const t = hubTest();
    const { agent, key } = await machineKeyFor(t, "laptop", "reviewer");
    await t.mutation(internal.agents.revokeMachineKey, { agent });

    expect(
      await refusalOf(t.run((ctx) => recordAgentAccess(ctx.db, key, 1_700_000_000_000))),
    ).toEqual({ code: "key-refused", reason: "machine key revoked" });
    expect((await t.query(internal.agents.listMachineKeys, {}))[0]?.seenAt).toBeUndefined();
  });
});
