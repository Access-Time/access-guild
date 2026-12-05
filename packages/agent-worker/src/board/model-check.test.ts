import { ModelCheckRefused } from "@access-guild/agent-runtime/model-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BuildBoard, startBuildBoard } from "../../testing/build-board.ts";
import { built, parseCompletion, recordingBuild } from "../../testing/build-task.ts";
import { ModelCallFailed } from "./attempt.ts";

let board: BuildBoard;

beforeEach(async () => {
  board = await startBuildBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  await board.close();
});

const unavailable = () => {
  throw new Error("model API answered 429: usage_limit_reached");
};

describe("a model the model API cannot serve", () => {
  it("releases a claimed task without an attempt when the model check fails, for another worker to take", async () => {
    const { id } = await board.admit();
    const out = recordingBuild(board.producer);
    const outOfUsage = board.start(out.analysis, {
      findWork: false,
      modelCheck: async () => unavailable(),
    });

    expect(await outOfUsage.consider(id)).toEqual({
      outcome: "released",
      reason: "the model API cannot serve the model: model API answered 429: usage_limit_reached",
    });
    expect(out.calls).toHaveLength(0);
    expect((await board.taskOf(id))?.state).toBe("ready");
    expect(await board.recordKinds(id)).toEqual([]);

    const other = recordingBuild(board.producer);
    board.start(other.analysis, {
      board: (await board.workerProcess()).board,
      modelCheck: async () => {},
    });
    const task = await board.settled(id, "completed");
    expect(parseCompletion(task?.result).attemptId).toMatch(/-a1$/);
  });

  it("releases the task when a model call fails and the model check fails too; the attempt costs no retry or budget", async () => {
    const { id } = await board.admit();
    let checks = 0;
    const out = recordingBuild(board.producer, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const outOfUsage = board.start(out.analysis, {
      findWork: false,
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) unavailable();
      },
    });

    expect((await outOfUsage.consider(id)).outcome).toBe("released");
    expect((await board.taskOf(id))?.state).toBe("ready");
    const [ended] = await board.records(id, "build-attempt-ended");
    expect(ended).toMatchObject({ outcome: "model-unavailable" });

    let tries = 0;
    const other = recordingBuild(board.producer, async (input) => {
      tries += 1;
      if (tries < 3) throw new Error("transient");
      return built(input);
    });
    board.start(other.analysis, {
      board: (await board.workerProcess()).board,
      modelCheck: async () => {},
    });
    await board.settled(id, "completed");
    const attempts = await board.records(id, "build-attempt");
    expect(attempts).toHaveLength(4);
    expect(attempts[1]?.budgetStartedAt).toBe(attempts[1]?.startedAt);
    expect(attempts[1]?.budgetStartedAt).not.toBe(attempts[0]?.budgetStartedAt);
  });

  it("counts a failed model call as a normal retry when the model check passes: the task, not the model API", async () => {
    const { id } = await board.admit();
    const { analysis } = recordingBuild(board.producer, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    board.start(analysis, { transientRetries: 0, modelCheck: async () => {} });

    const task = await board.settled(id, "failed");
    expect(task?.reason).toMatch(/MODEL_CALL_FAILED/);
  });

  it("does not spend the budget while the task waits released through a long outage: the attempt still runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    let tries = 0;
    let checks = 0;
    const out = recordingBuild(board.producer, async () => {
      tries += 1;
      if (tries === 1) throw new Error("transient");
      throw new ModelCallFailed("Eve session wrun_2 failed (MODEL_CALL_FAILED)");
    });
    const first = board.start(out.analysis, {
      findWork: false,
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) unavailable();
      },
    });
    expect((await first.consider(id)).outcome).toBe("released");
    expect(await board.records(id, "build-released")).toHaveLength(1);

    vi.setSystemTime(Date.now() + 60 * 60_000);
    const other = recordingBuild(board.producer);
    board.start(other.analysis, {
      board: (await board.workerProcess()).board,
      modelCheck: async () => {},
    });
    const task = await board.settled(id, "completed");

    expect(parseCompletion(task?.result).attemptId).toMatch(/-a3$/);
    expect(other.calls).toHaveLength(1);
    const attempts = await board.records(id, "build-attempt");
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 2]);
    const last = attempts[2] ?? {};
    expect(last.budgetStartedAt).toBe(attempts[0]?.budgetStartedAt);
    const budgetMs = Date.parse(String(last.deadlineAt)) - Date.parse(String(last.budgetStartedAt));
    expect(budgetMs).toBeGreaterThan(80 * 60_000 - 5_000);
  });

  it("halts, releasing the task without an attempt, when the model check is refused before an attempt", async () => {
    const { id } = await board.admit();
    const next = await board.admit();
    const lines: string[] = [];
    const out = recordingBuild(board.producer);
    const worker = board.startAgent(out.analysis, {
      findWork: false,
      log: (line) => lines.push(line),
      modelCheck: async () => {
        throw new ModelCheckRefused(
          "auth",
          "model API answered 401 for m: it refused the builder's client key or the provider's login",
          "`pnpm factory model-api`",
          "invalid api key",
        );
      },
    });

    expect(await worker.consider(id)).toMatchObject({ outcome: "released" });
    expect((await board.taskOf(id))?.state).toBe("ready");
    expect(await board.records(id, "build-attempt")).toHaveLength(0);
    expect(out.calls).toHaveLength(0);
    expect(await worker.consider(next.id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/^worker halted: auth failure: model API answered 401/),
    });
    expect((await board.taskOf(next.id))?.state).toBe("ready");
    const log = lines.join("\n");
    expect(log).toMatch(/halted: auth failure: .*Fix it \(`pnpm factory model-api`\)/);
    expect(log).toMatch(/model API said: invalid api key/);
    const thread = await board.producer.thread(id);
    expect(thread.replies.map((reply) => reply.text).join("\n")).not.toMatch(/invalid api key/);
  });

  it("fails the task and halts when a model call fails and the model check is refused: the operator's setup, not the model API", async () => {
    const { id } = await board.admit();
    let checks = 0;
    const out = recordingBuild(board.producer, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const worker = board.startAgent(out.analysis, {
      findWork: false,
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
    const [evidence] = await board.records(id, "build-incomplete");
    expect(evidence).toMatchObject({ cause: "config", attempts: [{ outcome: "config" }] });
    const next = await board.admit();
    expect((await worker.consider(next.id)).outcome).toBe("skipped");
  });

  it("claims nothing after a failed model check until a later check passes", async () => {
    const { id } = await board.admit();
    const results = ["fail", "fail", "pass"];
    const seen: string[] = [];
    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis, {
      modelPauseMs: { min: 20, max: 40 },
      modelCheck: async () => {
        const result = results[seen.length] ?? "pass";
        seen.push(result);
        if (result === "fail") unavailable();
      },
    });

    await board.settled(id, "completed");
    expect(seen.slice(0, 3)).toEqual(["fail", "fail", "pass"]);
    expect(calls).toHaveLength(1);
  });
});
