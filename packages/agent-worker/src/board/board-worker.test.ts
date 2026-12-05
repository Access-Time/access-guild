import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BuildBoard,
  type BuildWorkerOptions,
  startBuildBoard,
} from "../../testing/build-board.ts";
import {
  type BuildRequest,
  built,
  parseCompletion,
  recordingBuild,
} from "../../testing/build-task.ts";
import { aborted } from "../../testing/worker-harness.ts";
import {
  AttemptError,
  type AttemptInput,
  PAIR_AGAIN_INSTRUCTION,
  type RunAttempt,
} from "./attempt.ts";

let board: BuildBoard;

beforeEach(async () => {
  board = await startBuildBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  await board.close();
});

const start = (run: RunAttempt<BuildRequest, { text: string }>, options: BuildWorkerOptions = {}) =>
  board.start(run, { findWork: false, ...options });

describe("a Board worker for a task type", () => {
  it("claims a trusted task of its kind, records the attempt, stores the result and completes naming it", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer);
    const worker = start(analysis);

    expect(await worker.consider(id)).toEqual({
      outcome: "completed",
      attemptId: `build-${id}-e1-a1`,
    });
    expect(calls[0]?.input.request).toEqual({
      spec: expect.stringMatching(/^spec-\d+$/),
      version: "v1",
    });
    expect(calls[0]?.taskAtStart.task?.state).toBe("claimed");
    expect(calls[0]?.taskAtStart.task?.claim?.actor).toBe(board.workerActor);
    expect(await board.recordKinds(id)).toEqual([
      "build-attempt",
      "build-session",
      "build-artifact-stored",
      "build-artifact-confirmed",
    ]);

    const task = await board.taskOf(id);
    expect(task?.state).toBe("completed");
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(`build-${id}-e1-a1`);
    const stored = (await board.workerReplies(id)).find(
      (r) => r.id === completion.artifact.message,
    );
    expect(stored?.text).toMatch(/^Artifact for spec-\d+: built spec-\d+/);
    expect(stored?.attachments[0]?.name).toBe("build-artifact.json");
    const bytes = new Uint8Array(
      await (await board.producer.download(completion.artifact.attachment)).arrayBuffer(),
    );
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(completion.artifact.sha256);
    expect(JSON.parse(new TextDecoder().decode(bytes)).binding).toEqual({
      taskId: id,
      spec: stored?.text.match(/spec-\d+/)?.[0],
      version: "v1",
      attemptId: completion.attemptId,
    });
  });

  it("fails a task whose request is invalid, without running an attempt", async () => {
    const { task } = await board.producer.tasks.create("build", {
      text: "{}",
      labels: { kind: "build" },
      noSync: true,
    });
    const run = vi.fn(built);
    const worker = start(run);
    expect(await worker.consider(task.id)).toEqual({
      outcome: "failed",
      reason: "build request is invalid: not a build request",
    });
    expect(run).not.toHaveBeenCalled();
    expect((await board.taskOf(task.id))?.state).toBe("failed");
  });

  it("retries transient failures in fresh attempts, then fails the task INCOMPLETE and ends the budget", async () => {
    const { id } = await board.admit();
    const attempts: string[] = [];
    const worker = start(async ({ attemptId }) => {
      attempts.push(attemptId);
      if (attempts.length === 2) return { text: "" };
      throw new Error("compiler crashed");
    });

    const outcome = await worker.consider(id);
    expect(outcome.outcome).toBe("failed");
    expect(attempts).toEqual([1, 2, 3].map((n) => `build-${id}-e1-a${n}`));
    const task = await board.taskOf(id);
    expect(task?.reason).toMatch(
      /^3 attempts did not finish .*compiler crashed; build INCOMPLETE$/,
    );
    expect(task?.result).toBeNull();
    const replies = await board.workerReplies(id);
    const ends = replies.filter((reply) => reply.text.includes("```build-attempt-ended"));
    expect(ends[1]?.text).toContain(
      "build analysis produced an invalid artifact: the artifact is empty",
    );
    expect(replies.at(-2)?.text).toMatch(
      /^Build of spec-\d+@v1 could not finish: .*\n\nVerdict: INCOMPLETE\. The spec was not built to a conclusion and no artifact is accepted\./,
    );
    expect((await board.recordKinds(id)).slice(-2)).toEqual(["build-incomplete", "build-settled"]);
  });

  it("holds the task for a person, then starts a new budget once they unblock it", async () => {
    const { id } = await board.admit();
    let asked = false;
    const worker = start(async (input) => {
      if (!asked) {
        asked = true;
        throw new AttemptError("needs-input", "Which target platform?");
      }
      return built(input);
    });

    expect(await worker.consider(id)).toEqual({
      outcome: "blocked",
      question: "Which target platform?",
    });
    expect((await board.taskOf(id))?.state).toBe("blocked");
    const blocked = (await board.workerReplies(id)).find((r) =>
      r.text.includes("```build-blocked"),
    );
    expect(blocked?.text).toContain(
      "The builder does not guess this. Answer in this thread and unblock the task to build again.",
    );
    expect((await board.recordKinds(id)).slice(-1)).toEqual(["build-settled"]);

    await board.producer.reply(id, { text: "Build for linux.", noSync: true });
    await board.producer.tasks.unblock(id);
    const done = await worker.consider(id);
    expect(done).toMatchObject({ outcome: "completed", attemptId: expect.stringMatching(/-a1$/) });
    const attempt = (await board.workerReplies(id)).filter((r) =>
      r.text.includes("```build-attempt\n"),
    );
    expect(attempt.at(-1)?.text).toContain(
      "A new execution budget: the previous one ended with build-settled.",
    );
  });

  it("fails the task with INCOMPLETE evidence and halts on an auth failure: later tasks stay ready", async () => {
    const first = await board.admit();
    const second = await board.admit();
    const halts: string[] = [];
    const logs: string[] = [];
    const run = vi.fn<RunAttempt<BuildRequest, { text: string }>>(async ({ recordSession }) => {
      recordSession("ses_auth");
      throw new AttemptError("auth", "the model API refused the client key", "renew the key");
    });
    const worker = start(run, {
      onHalt: (reason) => halts.push(reason),
      log: (line) => logs.push(line),
    });

    expect((await worker.consider(first.id)).outcome).toBe("failed");
    expect(run).toHaveBeenCalledTimes(1);
    expect((await board.taskOf(first.id))?.reason).toBe(
      "auth: the model API refused the client key",
    );
    const [evidence] = await board.records(first.id, "build-incomplete");
    expect(evidence).toMatchObject({
      verdict: "INCOMPLETE",
      cause: "auth",
      attempts: [expect.objectContaining({ sessions: ["ses_auth"] })],
    });
    expect(await worker.consider(second.id)).toEqual({
      outcome: "skipped",
      reason: "worker halted: auth failure: the model API refused the client key",
    });
    expect((await board.taskOf(second.id))?.state).toBe("ready");
    expect(run).toHaveBeenCalledTimes(1);
    expect(halts).toEqual([
      "auth failure: the model API refused the client key. Fix it (renew the key), then run `pnpm factory resume`.",
    ]);
    expect(logs).toContain(
      "halted: auth failure: the model API refused the client key. Fix it (renew the key), then run `pnpm factory resume`. Queued tasks stay ready.",
    );
  });

  it("reports the halt when Board rejects its credential on claim-and-wait, claiming nothing", async () => {
    const { id } = await board.admit();
    const run = vi.fn(built);
    const halts: string[] = [];
    board.start(run, {
      board: (await board.workerProcess("a-key-board-does-not-know")).board,
      boardRefused: {
        cause: "Board rejected the builder's key (401)",
        instruction: PAIR_AGAIN_INSTRUCTION,
      },
      onHalt: (reason) => halts.push(reason),
    });

    await vi.waitFor(() => expect(halts).toHaveLength(1));
    expect(halts[0]).toBe(
      "config failure: Board rejected the builder's key (401). Pair this machine again with `pnpm factory setup`.",
    );
    expect(run).not.toHaveBeenCalled();
    expect((await board.taskOf(id))?.state).toBe("ready");
  });

  it("releases the held task when it stops, then starts a fresh attempt with fresh sessions", async () => {
    const { id } = await board.admit();
    let stopped: unknown;
    const first = start(async ({ recordSession, signal }) => {
      recordSession("ses_interrupted");
      stopped = await aborted(signal);
      throw new Error("stopped");
    });
    const working = first.consider(id);
    await vi.waitFor(async () => expect(await board.recordKinds(id)).toContain("build-session"));
    await first.stop();
    expect((await working).outcome).toBe("claim-lost");
    expect(stopped).toBeDefined();
    const released = await board.taskOf(id);
    expect(released?.state).toBe("ready");
    expect(released?.result).toBeNull();

    const fresh: AttemptInput<BuildRequest>[] = [];
    const worker = start(async (input) => {
      fresh.push(input);
      return { text: "built again" };
    });
    const done = await worker.consider(id);
    expect(done).toMatchObject({ outcome: "completed" });
    expect(done).not.toMatchObject({ attemptId: `build-${id}-e1-a1` });
    expect(fresh[0]?.attemptId).toMatch(new RegExp(`^build-${id}-e\\d+-a2$`));
    expect(await board.recordKinds(id)).not.toContain("build-attempt-resumed");
  });

  it("drains: finishes the task in hand, then claims nothing more", async () => {
    const { id } = await board.admit();
    let finish = () => {};
    const worker = board.start(
      async (input) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return built(input);
      },
      { claimWaitSeconds: 1 },
    );
    await vi.waitFor(async () => expect(await board.recordKinds(id)).toContain("build-attempt"));
    const later = await board.admit();

    const draining = worker.drain();
    finish();
    await draining;

    expect((await board.taskOf(id))?.state).toBe("completed");
    expect((await board.taskOf(later.id))?.state).toBe("ready");
  });

  it("stops the attempt when the claim is lost and stores nothing", async () => {
    const { id } = await board.admit();
    let reason: unknown;
    const worker = start(
      async ({ signal }) => {
        reason = await aborted(signal);
        return { text: "too late" };
      },
      { renewIntervalMs: 50 },
    );
    const working = worker.consider(id);
    await vi.waitFor(async () => expect(await board.recordKinds(id)).toContain("build-attempt"));
    await board.producer.tasks.cancel(id, "no longer needed");

    expect((await working).outcome).toBe("claim-lost");
    expect(String(reason)).toMatch(/claim lost/);
    expect(await board.recordKinds(id)).toEqual(["build-attempt"]);
    expect((await board.taskOf(id))?.state).toBe("canceled");
  });
});
