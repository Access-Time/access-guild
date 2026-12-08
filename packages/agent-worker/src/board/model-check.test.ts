import { ModelCheckRefused } from "@access-guild/agent-runtime/model-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explained, recordingAnalysis } from "../../testing/explain-task.ts";
import { type FakeWorkers, startFakeWorkers } from "../../testing/fake-worker.ts";
import { until } from "../../testing/worker-harness.ts";
import { ModelCallFailed } from "./attempt.ts";

let workers: FakeWorkers;

beforeEach(() => {
  workers = startFakeWorkers();
});

afterEach(async () => {
  vi.useRealTimers();
  await workers.close();
});

const unavailable = () => {
  throw new Error("model API answered 429: usage_limit_reached");
};

const checkRefusal = (error: unknown) => (error instanceof ModelCheckRefused ? error : null);

const typesOf = (taskId: string) => workers.fake.events(taskId).map((event) => event.type);

const releasedEvents = (taskId: string) =>
  workers.fake.events(taskId).filter((event) => event.type === "released");

describe("a model the model API cannot serve", () => {
  it("releases a claimed task as paused, without an attempt, when the model check fails, for another worker to take", async () => {
    const id = workers.fake.admit("explain");
    const out = recordingAnalysis();
    const outOfUsage = workers.start(out.analysis, {
      findWork: false,
      modelCheck: async () => unavailable(),
    });

    expect(await outOfUsage.consider(id)).toEqual({
      outcome: "released",
      reason: "the model API cannot serve the model: model API answered 429: usage_limit_reached",
    });
    expect(out.calls).toHaveLength(0);
    expect(typesOf(id)).toEqual(["created", "claimed", "released"]);
    expect(releasedEvents(id)[0]?.data).toMatchObject({ cause: "paused" });

    const other = recordingAnalysis();
    const elsewhere = workers.fake.client(workers.fake.machineKey("other", "explainer"));
    workers.start(other.analysis, { board: elsewhere, modelCheck: async () => {} });
    await until(
      () => workers.fake.task(id).state,
      (state) => state === "completed",
    );
    expect(workers.fake.task(id).result?.attempt).toBe(`explain-${id}-e2-a1`);
  });

  it("releases the task as paused when a model call fails and the model check fails too; the attempt does not count", async () => {
    const id = workers.fake.admit("explain");
    let checks = 0;
    const out = recordingAnalysis(async (input) => {
      input.recordSession("wrun_1");
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const outOfUsage = workers.start(out.analysis, {
      findWork: false,
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) unavailable();
      },
    });

    expect((await outOfUsage.consider(id)).outcome).toBe("released");
    const task = workers.fake.task(id);
    expect(task).toMatchObject({ state: "ready", budget: { counted: 0 } });
    expect(task.events.find((event) => event.type === "attempt-ended")?.data).toEqual({
      attemptId: `explain-${id}-e1-a1`,
      outcome: "released",
      cause: "the model API cannot serve the model: model API answered 429: usage_limit_reached",
      sessions: ["wrun_1"],
    });
    expect(releasedEvents(id)[0]?.data).toMatchObject({ cause: "paused" });
  });

  it("counts a failed model call as a transient attempt when the model check passes: the task, not the model API", async () => {
    const id = workers.fake.admit("explain");
    const { analysis } = recordingAnalysis(async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const worker = workers.start(analysis, { findWork: false, modelCheck: async () => {} });

    expect(await worker.consider(id)).toEqual({
      outcome: "failed",
      reason: "execution budget spent: no attempt left",
    });
    expect(
      workers.fake.events(id).find((event) => event.type === "attempt-ended")?.data?.cause,
    ).toMatch(/MODEL_CALL_FAILED/);
  });

  it("halts, releasing the task without an attempt, when the model check is refused before an attempt", async () => {
    const id = workers.fake.admit("explain");
    const next = workers.fake.admit("explain");
    const out = recordingAnalysis();
    const worker = workers.start(out.analysis, {
      findWork: false,
      checkRefusal,
      modelCheck: async () => {
        throw new ModelCheckRefused(
          "auth",
          "model API answered 401 for m: it refused the explainer's client key or the provider's login",
          "`pnpm factory model-api`",
          "invalid api key",
        );
      },
    });

    expect(await worker.consider(id)).toMatchObject({ outcome: "released" });
    expect(workers.fake.task(id).state).toBe("ready");
    expect(typesOf(id)).not.toContain("attempt-started");
    expect(out.calls).toHaveLength(0);
    expect(await worker.consider(next)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/^worker halted: auth failure: model API answered 401/),
    });
    expect(workers.fake.task(next).state).toBe("ready");
    const log = workers.logs.join("\n");
    expect(log).toMatch(/halted: auth failure: .*Fix it \(`pnpm factory model-api`\)/);
    expect(log).toMatch(/model API said: invalid api key/);
    expect(JSON.stringify(workers.fake.events(id))).not.toMatch(/invalid api key/);
  });

  it("fails the task and halts when a model call fails and the model check is refused: the operator's setup, not the model API", async () => {
    const id = workers.fake.admit("explain");
    let checks = 0;
    const out = recordingAnalysis(async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const worker = workers.start(out.analysis, {
      findWork: false,
      checkRefusal,
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) {
          throw new ModelCheckRefused(
            "config",
            "Model API key is unreadable (ENOENT); run credential bootstrap.",
            "`pnpm factory model-api`",
          );
        }
      },
    });

    expect(await worker.consider(id)).toMatchObject({
      outcome: "failed",
      reason: expect.stringMatching(/^config: Model API key is unreadable/),
    });
    expect(workers.fake.task(id).state).toBe("failed");
    expect((await worker.consider(workers.fake.admit("explain"))).outcome).toBe("skipped");
  });

  it("claims nothing after a failed model check until a later check passes", async () => {
    const id = workers.fake.admit("explain");
    const results = ["fail", "fail", "pass"];
    const seen: string[] = [];
    const { analysis, calls } = recordingAnalysis(explained);
    workers.start(analysis, {
      modelPauseMs: { min: 20, max: 40 },
      modelCheck: async () => {
        const result = results[seen.length] ?? "pass";
        seen.push(result);
        if (result === "fail") unavailable();
      },
    });

    await until(
      () => workers.fake.task(id).state,
      (state) => state === "completed",
    );
    expect(seen.slice(0, 3)).toEqual(["fail", "fail", "pass"]);
    expect(calls).toHaveLength(1);
    expect(workers.fake.task(id).budget.counted).toBe(1);
  });
});
