import { createHash } from "node:crypto";
import type { Board, MessageView } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LocalBoard, startLocalBoard } from "../testing/local-board.ts";
import {
  AttemptError,
  type AttemptInput,
  type Binding,
  type BoardWorker,
  type BoardWorkerOptions,
  PAIR_AGAIN_INSTRUCTION,
  type RunAttempt,
  startBoardWorker,
  type TaskType,
} from "./board-worker.ts";

/**
 * The Board task lifecycle for a task type other than review: a "builder" working `kind=build`
 * tasks in the `build` channel. The reviewer's own configuration is proven in agents/reviewer.
 */
const CHANNEL = "build";

interface BuildRequest {
  spec: string;
  version: string;
}
type BuildSubject = { taskId: string; spec: string; version: string };
interface BuildOutput {
  text: string;
}
interface BuildResult {
  binding: Binding<BuildSubject>;
  text: string;
}

const buildType: TaskType<BuildRequest, BuildSubject, BuildOutput, BuildResult> = {
  kind: "build",
  names: {
    worker: "builder",
    result: "artifact",
    subject: "spec",
    worked: "built",
    snapshot: "spec version",
  },
  parseRequest(text) {
    const value = JSON.parse(text) as Partial<BuildRequest>;
    if (typeof value.spec !== "string" || typeof value.version !== "string") {
      throw new Error("not a build request");
    }
    return { spec: value.spec, version: value.version };
  },
  subject: (taskId, request) => ({ taskId, spec: request.spec, version: request.version }),
  describe: ({ spec, version }) => `${spec}@${version}`,
  snapshot: ({ spec, version }) =>
    typeof spec === "string" && typeof version === "string" ? { spec, version } : null,
  bind(output, binding) {
    if (!output.text) throw new Error("the artifact is empty");
    return { binding, text: output.text };
  },
  parseResult(value) {
    const result = value as BuildResult;
    if (!result?.binding || typeof result.text !== "string") throw new Error("not an artifact");
    return result;
  },
  bindingOf: (result) => result.binding,
  summary: (result) => `Artifact for ${result.binding.spec}: ${result.text}`,
  outcome: () => "BUILT",
  completion: (result, stored) =>
    JSON.stringify({ attemptId: result.binding.attemptId, artifact: stored }),
};

/** Past any lease the worker asked for (five minutes). */
const PAST_LEASE_MS = 6 * 60_000;

let board: LocalBoard;
let workers: BoardWorker[] = [];

beforeEach(async () => {
  board = await startLocalBoard(CHANNEL);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const worker of workers) await worker.stop();
  workers = [];
  await board.close();
});

/** A worker process; it only works tasks given to `consider` unless `findWork` is set. */
async function start(
  run: RunAttempt<BuildRequest, BuildOutput>,
  options: Partial<BoardWorkerOptions<BuildRequest, BuildSubject, BuildOutput, BuildResult>> = {},
  key?: string,
) {
  const process_ = await board.workerProcess(key);
  const worker = startBoardWorker({
    board: process_.board,
    channel: CHANNEL,
    trustedProducer: board.trustedProducer,
    type: buildType,
    run,
    findWork: false,
    retryDelayMs: 0,
    log: process.env.DEBUG_WORKER ? (line) => console.log(line) : () => {},
    ...options,
  });
  workers.push(worker);
  return { worker, process: process_ };
}

let sequence = 0;
async function admit(by: Board = board.producer, labels: Record<string, string> = {}) {
  sequence += 1;
  const { task } = await by.tasks.create(CHANNEL, {
    text: JSON.stringify({ spec: `spec-${sequence}`, version: "v1" }),
    labels: { kind: "build", ...labels },
    noSync: true,
  });
  return task.id;
}

const taskOf = async (id: string) => (await board.producer.thread(id)).message.task;
const workerReplies = async (id: string): Promise<MessageView[]> =>
  (await board.producer.thread(id)).replies.filter((reply) => reply.by.actor === board.workerActor);
/** The record kind ending each of the worker's replies, in thread order. */
const recordKinds = async (id: string) =>
  (await workerReplies(id)).map((reply) => /```([a-z-]+)\n[^`]*```$/.exec(reply.text)?.[1]);

const built: RunAttempt<BuildRequest, BuildOutput> = async ({ request, recordSession }) => {
  recordSession("ses_1");
  return { text: `built ${request.spec}` };
};

/** Resolves when `signal` aborts, with its reason. */
const aborted = (signal: AbortSignal) =>
  new Promise<unknown>((resolve) =>
    signal.aborted
      ? resolve(signal.reason)
      : signal.addEventListener("abort", () => resolve(signal.reason), { once: true }),
  );

describe("a Board worker for another task type", () => {
  it("claims a trusted task of its kind, records the attempt, stores the result and completes naming it", async () => {
    const id = await admit();
    const seen: AttemptInput<BuildRequest>[] = [];
    const { worker } = await start(async (input) => {
      seen.push(input);
      return built(input);
    });

    expect(await worker.consider(id)).toEqual({
      outcome: "completed",
      attemptId: `build-${id}-e1-a1`,
    });
    expect(seen[0]?.request).toEqual({ spec: "spec-1", version: "v1" });
    expect(await recordKinds(id)).toEqual([
      "build-attempt",
      "build-session",
      "build-artifact-stored",
      "build-artifact-confirmed",
    ]);

    const task = await taskOf(id);
    expect(task?.state).toBe("completed");
    const completion = JSON.parse(task?.result ?? "") as {
      attemptId: string;
      artifact: { message: string; attachment: string; sha256: string };
    };
    expect(completion.attemptId).toBe(`build-${id}-e1-a1`);
    const stored = (await workerReplies(id)).find((r) => r.id === completion.artifact.message);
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

  it("re-checks trust on every claim: a task another writer made is released and never worked", async () => {
    const untrusted = await admit(board.outsider);
    const run = vi.fn(built);
    const logs: string[] = [];
    await start(run, {
      findWork: true,
      claimWaitSeconds: 1,
      releasedBackoffMs: 60_000,
      log: (line) => logs.push(line),
    });

    await vi.waitFor(() =>
      expect(logs.join("\n")).toMatch(/released: producer .* not the trusted/),
    );
    expect(run).not.toHaveBeenCalled();
    expect((await taskOf(untrusted))?.state).toBe("ready");
  });

  it("works only its own kind and channel when given a task directly", async () => {
    const other = await admit(board.producer, { kind: "review" });
    const run = vi.fn(built);
    const { worker } = await start(run);
    expect(await worker.consider(other)).toEqual({
      outcome: "denied",
      reason: "not labelled kind=build",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("fails a task whose request is invalid, without running an attempt", async () => {
    const { task } = await board.producer.tasks.create(CHANNEL, {
      text: "{}",
      labels: { kind: "build" },
      noSync: true,
    });
    const run = vi.fn(built);
    const { worker } = await start(run);
    expect(await worker.consider(task.id)).toEqual({
      outcome: "failed",
      reason: "build request is invalid: not a build request",
    });
    expect(run).not.toHaveBeenCalled();
    expect((await taskOf(task.id))?.state).toBe("failed");
  });

  it("retries transient failures in fresh attempts, then fails the task INCOMPLETE and ends the budget", async () => {
    const id = await admit();
    const attempts: string[] = [];
    const { worker } = await start(async ({ attemptId }) => {
      attempts.push(attemptId);
      if (attempts.length === 2) return { text: "" };
      throw new Error("compiler crashed");
    });

    const outcome = await worker.consider(id);
    expect(outcome.outcome).toBe("failed");
    expect(attempts).toEqual([1, 2, 3].map((n) => `build-${id}-e1-a${n}`));
    const task = await taskOf(id);
    expect(task?.reason).toMatch(/^3 attempts did not finish .*build INCOMPLETE$/);
    const replies = await workerReplies(id);
    const ends = replies.filter((reply) => reply.text.includes("```build-attempt-ended"));
    expect(ends[1]?.text).toContain(
      "build analysis produced an invalid artifact: the artifact is empty",
    );
    expect(replies.at(-2)?.text).toMatch(
      /^Build of spec-\d+@v1 could not finish: .*\n\nVerdict: INCOMPLETE\. The spec was not built to a conclusion and no artifact is accepted\./,
    );
    expect((await recordKinds(id)).slice(-2)).toEqual(["build-incomplete", "build-settled"]);
  });

  it("holds the task for a person, then starts a new budget once they unblock it", async () => {
    const id = await admit();
    let asked = false;
    const { worker } = await start(async (input) => {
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
    expect((await taskOf(id))?.state).toBe("blocked");
    const blocked = (await workerReplies(id)).find((r) => r.text.includes("```build-blocked"));
    expect(blocked?.text).toContain(
      "The builder does not guess this. Answer in this thread and unblock the task to build again.",
    );
    expect((await recordKinds(id)).slice(-1)).toEqual(["build-settled"]);

    await board.producer.tasks.unblock(id);
    expect((await worker.consider(id)).outcome).toBe("completed");
    const attempt = (await workerReplies(id)).filter((r) => r.text.includes("```build-attempt\n"));
    expect(attempt.at(-1)?.text).toContain(
      "A new execution budget: the previous one ended with build-settled.",
    );
  });

  it("fails the task and halts on an auth failure: later tasks stay ready", async () => {
    const first = await admit();
    const second = await admit();
    const halts: string[] = [];
    const logs: string[] = [];
    const { worker } = await start(
      async () => {
        throw new AttemptError("auth", "the model API refused the client key", "renew the key");
      },
      { onHalt: (reason) => halts.push(reason), log: (line) => logs.push(line) },
    );

    expect((await worker.consider(first)).outcome).toBe("failed");
    expect((await taskOf(first))?.reason).toBe("auth: the model API refused the client key");
    expect(await worker.consider(second)).toEqual({
      outcome: "skipped",
      reason: "worker halted: auth failure: the model API refused the client key",
    });
    expect((await taskOf(second))?.state).toBe("ready");
    expect(halts).toEqual([
      "auth failure: the model API refused the client key. Fix it (renew the key), then run `pnpm factory resume`.",
    ]);
    expect(logs).toContain(
      "halted: auth failure: the model API refused the client key. Fix it (renew the key), then run `pnpm factory resume`. Queued tasks stay ready.",
    );
  });

  it("reports the halt when Board rejects its credential on claim-and-wait, claiming nothing", async () => {
    const id = await admit();
    const run = vi.fn(built);
    const halts: string[] = [];
    await start(
      run,
      {
        findWork: true,
        boardRefused: {
          cause: "Board rejected the builder's key (401)",
          instruction: PAIR_AGAIN_INSTRUCTION,
        },
        onHalt: (reason) => halts.push(reason),
      },
      "a-key-board-does-not-know",
    );

    await vi.waitFor(() => expect(halts).toHaveLength(1));
    expect(halts[0]).toBe(
      "config failure: Board rejected the builder's key (401). Pair this machine again with `pnpm factory setup`.",
    );
    expect(run).not.toHaveBeenCalled();
    expect((await taskOf(id))?.state).toBe("ready");
  });

  it("releases the task without an attempt when the model cannot serve it, and halts on a refused check", async () => {
    const id = await admit();
    const run = vi.fn(built);
    const down = await start(run, {
      modelCheck: async () => {
        throw new Error("503 from the model API");
      },
    });
    expect(await down.worker.consider(id)).toEqual({
      outcome: "released",
      reason: "the model API cannot serve the model: 503 from the model API",
    });
    expect((await taskOf(id))?.state).toBe("ready");
    expect(await recordKinds(id)).toEqual([]);

    const refusal = { kind: "config" as const, message: "no such model", fix: "set the model" };
    const refused = await start(run, {
      modelCheck: async () => {
        throw refusal;
      },
      checkRefusal: (error) => (error === refusal ? refusal : null),
    });
    expect((await refused.worker.consider(id)).outcome).toBe("released");
    expect((await refused.worker.consider(id)).outcome).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  });

  it("starts a fresh attempt with fresh sessions after an interrupted one", async () => {
    const id = await admit();
    const first = await start(async ({ recordSession, signal }) => {
      recordSession("ses_interrupted");
      await aborted(signal);
      throw new Error("stopped");
    });
    const working = first.worker.consider(id);
    await vi.waitFor(async () => expect(await recordKinds(id)).toContain("build-session"));
    await first.worker.stop();
    expect((await working).outcome).toBe("claim-lost");

    const fresh: AttemptInput<BuildRequest>[] = [];
    const { worker } = await start(async (input) => {
      fresh.push(input);
      return { text: "built again" };
    });
    const done = await worker.consider(id);
    expect(done).toMatchObject({ outcome: "completed" });
    expect(done).not.toMatchObject({ attemptId: `build-${id}-e1-a1` });
    expect(fresh[0]?.attemptId).toMatch(new RegExp(`^build-${id}-e\\d+-a2$`));
    expect(await recordKinds(id)).not.toContain("build-attempt-resumed");
  });

  it("drains: finishes the task in hand, then claims nothing more", async () => {
    const id = await admit();
    let finish = () => {};
    const { worker } = await start(
      async (input) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return built(input);
      },
      { findWork: true, claimWaitSeconds: 1 },
    );
    await vi.waitFor(async () => expect(await recordKinds(id)).toContain("build-attempt"));
    const later = await admit();

    const draining = worker.drain();
    finish();
    await draining;

    expect((await taskOf(id))?.state).toBe("completed");
    expect((await taskOf(later))?.state).toBe("ready");
  });

  it("accepts a result an earlier claim stored but never completed, without working again", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const id = await admit();
    const dying = await start(built);
    dying.process.killOn(({ path }) => path.endsWith(`/tasks/${id}/complete`));
    expect((await dying.worker.consider(id)).outcome).toBe("skipped");
    expect(dying.process.killed()).toBe(true);
    expect((await taskOf(id))?.result).toBeNull();

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const run = vi.fn(built);
    const { worker } = await start(run);
    expect(await worker.consider(id)).toEqual({
      outcome: "completed",
      attemptId: `build-${id}-e1-a1`,
      reconciled: true,
    });
    expect(run).not.toHaveBeenCalled();
    const reconciled = (await workerReplies(id)).find((r) =>
      r.text.includes("```build-reconciled"),
    );
    expect(reconciled?.text).toMatch(/^Accepting build artifact \S+ of attempt build-/);
    expect(reconciled?.text).toContain('"artifact": {');
  });

  it("stops the attempt when the claim is lost and stores nothing", async () => {
    const id = await admit();
    let reason: unknown;
    const { worker } = await start(
      async ({ signal }) => {
        reason = await aborted(signal);
        return { text: "too late" };
      },
      { renewIntervalMs: 50 },
    );
    const working = worker.consider(id);
    await vi.waitFor(async () => expect(await recordKinds(id)).toContain("build-attempt"));
    await board.producer.tasks.cancel(id, "no longer needed");

    expect((await working).outcome).toBe("claim-lost");
    expect(String(reason)).toMatch(/claim lost/);
    expect(await recordKinds(id)).toEqual(["build-attempt"]);
    expect((await taskOf(id))?.state).toBe("canceled");
  });
});
