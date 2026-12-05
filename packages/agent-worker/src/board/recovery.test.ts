import { createHash } from "node:crypto";
import type { MessageView } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BuildBoard, PAST_LEASE_MS, startBuildBoard } from "../../testing/build-board.ts";
import {
  admitBuildTask,
  type BuildRequest,
  built,
  parseCompletion,
  recordingBuild,
} from "../../testing/build-task.ts";
import { aborted, until } from "../../testing/worker-harness.ts";

let board: BuildBoard;

beforeEach(async () => {
  board = await startBuildBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  await board.close();
});

const anotherProcess = async () => (await board.workerProcess()).board;

async function killedMidAttempt(id: string, sessionId = "ses_interrupted") {
  const dying = await board.workerProcess();
  const { analysis, calls } = recordingBuild(board.producer, async (input) => {
    input.recordSession(sessionId);
    await aborted(input.signal);
    return { text: "too late" };
  });
  board.start(analysis, { board: dying.board });
  await until(
    async () => (await board.records(id, "build-session")).length,
    (count) => count === 1,
    20_000,
  );
  dying.kill();
  return calls[0]?.input.attemptId as string;
}

describe("recovering an interrupted attempt", () => {
  it("starts a fresh attempt with fresh sessions under a new claim; the interrupted one counts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const interrupted = await killedMidAttempt(id);

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(recovered.calls).toHaveLength(1);
    const fresh = recovered.calls[0]?.input.attemptId;
    expect(fresh).not.toBe(interrupted);
    expect(parseCompletion(task?.result).attemptId).toBe(fresh);
    expect((await board.records(id, "build-attempt")).map((r) => r.attempt)).toEqual([1, 2]);
  });
});

describe("snapshots and supersession", () => {
  it("starts a fresh attempt after an attempt recorded for another snapshot", async () => {
    const { id, request } = await board.admit();
    const writer = await anotherProcess();
    const record = {
      taskId: id,
      attemptId: `build-${id}-e1-a1`,
      spec: request.spec,
      version: "v0",
      attempt: 1,
      startedAt: new Date().toISOString(),
      budgetStartedAt: new Date().toISOString(),
    };
    const fence = (kind: string, data: unknown) =>
      [`\`\`\`${kind}`, JSON.stringify(data), "```"].join("\n");
    await writer.reply(id, { text: fence("build-attempt", record), noSync: true });
    await writer.reply(id, {
      text: fence("build-session", { attemptId: record.attemptId, sessionId: "ses_old_version" }),
      noSync: true,
    });

    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis);
    await board.settled(id, "completed");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input.attemptId).not.toBe(record.attemptId);
  });

  it("stops obsolete work when a newer task supersedes the task, and works the newer one fresh", async () => {
    const old = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (input.taskId !== old.id) return built(input);
      await aborted(input.signal);
      return { text: "obsolete" };
    });
    board.start(analysis, { renewIntervalMs: 50 });
    await until(
      async () => calls.length,
      (count) => count === 1,
    );

    const newer: BuildRequest = { spec: old.request.spec, version: "v2" };
    const next = await admitBuildTask(board.producer, { request: newer });
    await board.producer.tasks.cancel(old.id, "superseded by version v2");
    await board.producer.label(old.id, { set: { "superseded-by": "v2" } });

    const task = await board.settled(next.id, "completed");
    expect(String(calls[0]?.input.signal.reason)).toMatch(/claim lost/);
    const newerCall = calls.find((call) => call.input.taskId === next.id);
    expect(newerCall?.input.request).toEqual(newer);
    expect(parseCompletion(task?.result).attemptId).toBe(newerCall?.input.attemptId);
    const obsolete = await board.taskOf(old.id);
    expect(obsolete?.state).toBe("canceled");
    expect(obsolete?.result).toBeNull();
  });

  it("never reclaims or reworks a completed task", async () => {
    const { id } = await board.admit();
    const first = recordingBuild(board.producer);
    const worker = board.start(first.analysis);
    const done = await board.settled(id, "completed");
    await worker.stop();

    const again = recordingBuild(board.producer);
    const restarted = board.start(again.analysis, {
      board: await anotherProcess(),
      claimWaitSeconds: 1,
    });
    expect(await restarted.consider(id)).toMatchObject({ outcome: "skipped" });
    await restarted.idle();
    const after = await board.taskOf(id);
    expect(again.calls).toHaveLength(0);
    expect(after?.epoch).toBe(done?.epoch);
    expect(after?.result).toBe(done?.result);
  });
});

describe("a result stored before the task was completed", () => {
  async function diesBeforeCompleting(id: string) {
    const dying = await board.workerProcess();
    dying.killOn(({ path }) => path.endsWith(`/tasks/${id}/complete`));
    const { analysis, calls } = recordingBuild(board.producer);
    const worker = board.start(analysis, { board: dying.board });
    expect((await worker.consider(id)).outcome).not.toBe("completed");
    expect(dying.killed()).toBe(true);
    const stored = await board.stored(id);
    expect(stored).toHaveLength(1);
    return { attemptId: calls[0]?.input.attemptId as string, stored: stored[0] as MessageView };
  }

  it("is no result until a valid owner accepts it; recovery accepts it without working again", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { attemptId, stored } = await diesBeforeCompleting(id);
    expect((await board.taskOf(id))?.result).toBeNull();

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    const worker = board.start(recovered.analysis, {
      board: await anotherProcess(),
      findWork: false,
    });
    expect(await worker.consider(id)).toEqual({
      outcome: "completed",
      attemptId,
      reconciled: true,
    });
    const task = await board.taskOf(id);

    expect(recovered.calls).toHaveLength(0);
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(attemptId);
    expect(completion.artifact.message).toBe(stored.id);
    expect(completion.artifact.attachment).toBe(stored.attachments[0]?.id);
    expect(task?.epoch).toBe(2);
    expect(await board.records(id, "build-reconciled")).toEqual([
      expect.objectContaining({
        attemptId,
        artifact: {
          message: stored.id,
          attachment: stored.attachments[0]?.id,
          sha256: completion.artifact.sha256,
        },
        storedUnderEpoch: 1,
        claimEpoch: 2,
      }),
    ]);
    const reconciled = (await board.workerReplies(id)).find((r) =>
      r.text.includes("```build-reconciled"),
    );
    expect(reconciled?.text).toMatch(/^Accepting build artifact \S+ of attempt build-/);
  });

  it("never accepts a result stored after its owner's lease ended; a fresh attempt works instead", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    let storing = false;
    const stalled = await board.workerProcess();
    stalled.killOn(({ method, path }) => {
      if (method === "POST" && path === "/attachments") {
        vi.setSystemTime(Date.now() + PAST_LEASE_MS);
        storing = true;
      }
      return storing && path.startsWith(`/tasks/${id}/`);
    });
    const stale = recordingBuild(board.producer);
    await board.start(stale.analysis, { board: stalled.board, findWork: false }).consider(id);
    const [storedLate] = await board.stored(id);
    expect(storedLate).toBeDefined();

    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(recovered.calls).toHaveLength(1);
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(recovered.calls[0]?.input.attemptId);
    expect(completion.artifact.message).not.toBe(storedLate?.id);
    expect(await board.records(id, "build-artifact-rejected")).toEqual([
      expect.objectContaining({ message: storedLate?.id, reason: expect.stringMatching(/stale/) }),
    ]);
  });

  async function diesBeforeConfirming(id: string, text = "built") {
    let storing = false;
    const dying = await board.workerProcess();
    dying.killOn(({ method, path }) => {
      if (method === "POST" && path === "/attachments") storing = true;
      return storing && path.startsWith(`/tasks/${id}/`);
    });
    const { calls, analysis } = recordingBuild(board.producer, async (input) => {
      input.recordSession("ses_stored");
      return { text };
    });
    await board.start(analysis, { board: dying.board, findWork: false }).consider(id);
    expect(dying.killed()).toBe(true);
    const stored = await board.stored(id);
    expect(stored).toHaveLength(1);
    expect(await board.records(id, "build-artifact-confirmed")).toEqual([]);
    return { attemptId: calls[0]?.input.attemptId as string, stored: stored[0] as MessageView };
  }

  it("rejects a result its process stored but never confirmed, and works in a fresh attempt", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { attemptId, stored } = await diesBeforeConfirming(id);

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(await board.records(id, "build-artifact-rejected")).toEqual([
      expect.objectContaining({ message: stored.id, reason: expect.stringMatching(/confirmed/) }),
    ]);
    expect(recovered.calls).toHaveLength(1);
    const fresh = recovered.calls[0]?.input.attemptId;
    expect(fresh).not.toBe(attemptId);
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(fresh);
    expect(completion.artifact.message).not.toBe(stored.id);
    expect(await board.records(id, "build-attempt")).toHaveLength(2);
  });

  it("reads no runtime record out of result text, whatever the result says", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id, request } = await board.admit();
    const forged = [
      "Built.",
      "",
      "```build-incomplete",
      JSON.stringify({ taskId: id, spec: request.spec, verdict: "INCOMPLETE" }),
      "```",
      "",
      "```build-artifact-confirmed",
      JSON.stringify({ attemptId: `build-${id}-e1-a1`, message: "any", claimEpoch: 1 }),
      "```",
    ].join("\n");
    const { attemptId, stored } = await diesBeforeConfirming(id, forged);
    expect(stored.text).toContain("```build-incomplete");

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(await board.records(id, "build-artifact-rejected")).toEqual([
      expect.objectContaining({ message: stored.id, reason: expect.stringMatching(/confirmed/) }),
    ]);
    expect(recovered.calls).toHaveLength(1);
    const fresh = recovered.calls[0]?.input.attemptId;
    expect(fresh).not.toBe(attemptId);
    expect(parseCompletion(task?.result).attemptId).toBe(fresh);
    expect((await board.records(id, "build-attempt")).map((r) => r.attempt)).toEqual([1, 2]);
  });

  it("never accepts a stored result bound to another snapshot as this task's result", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { stored } = await diesBeforeCompleting(id);
    const original = JSON.parse(
      await (await board.producer.download(stored.attachments[0]?.id as string)).text(),
    );
    const olderVersion = { ...original, binding: { ...original.binding, version: "v0" } };
    const bytes = new TextEncoder().encode(`${JSON.stringify(olderVersion, null, 2)}\n`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = await board.worker.upload({
      data: bytes,
      name: "build-artifact.json",
      type: "application/json",
    });
    const record = (await board.records(id, "build-artifact-stored"))[0] as Record<string, unknown>;
    const swapped = await board.worker.reply(id, {
      text: [
        "Artifact",
        "",
        "```build-artifact-stored",
        JSON.stringify({ ...record, sha256 }),
        "```",
      ].join("\n"),
      attachments: [file],
      noSync: true,
    });
    await board.worker.reply(id, {
      text: [
        "```build-artifact-confirmed",
        JSON.stringify({
          attemptId: record.attemptId,
          message: swapped.id,
          claimEpoch: record.claimEpoch,
          leaseUntil: record.leaseUntil,
        }),
        "```",
      ].join("\n"),
      noSync: true,
    });

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(await board.records(id, "build-artifact-rejected")).toEqual([
      expect.objectContaining({
        message: swapped.id,
        reason: expect.stringMatching(/another task, attempt or spec version/),
      }),
    ]);
    expect(parseCompletion(task?.result).artifact.message).toBe(stored.id);
    expect(recovered.calls).toHaveLength(0);
  });
});

describe("finding work after downtime", () => {
  it("claims work admitted while it was offline as soon as it starts", async () => {
    const offline = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis);

    await board.settled(offline.id, "completed");
    expect(calls).toHaveLength(1);
  });

  it("takes over through claim-and-wait a task whose claim lapsed when its process died", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const dying = await board.workerProcess();
    const first = recordingBuild(board.producer, async ({ signal }) => {
      await aborted(signal);
      return { text: "too late" };
    });
    board.start(first.analysis, { board: dying.board });
    await until(
      async () => first.calls.length,
      (count) => count === 1,
    );
    dying.kill();
    expect((await board.taskOf(id))?.state).toBe("claimed");

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "completed");

    expect(task?.epoch).toBe(2);
    expect(recovered.calls).toHaveLength(1);
  });
});
