import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BuildBoard, PAST_LEASE_MS, startBuildBoard } from "../../testing/build-board.ts";
import { built, parseCompletion, recordingBuild } from "../../testing/build-task.ts";
import { aborted, until } from "../../testing/worker-harness.ts";

let board: BuildBoard;

beforeEach(async () => {
  board = await startBuildBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  await board.close();
});

describe("finding work", () => {
  it("works one task at a time: work admitted while it is busy stays claimable until the current task settles", async () => {
    const first = await board.admit();
    let finish: () => void = () => {};
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (input.taskId === first.id) await new Promise<void>((resolve) => (finish = resolve));
      return built(input);
    });
    board.start(analysis);
    await until(
      async () => calls.length,
      (count) => count === 1,
    );

    const busy = await board.admit();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await board.taskOf(busy.id))?.state).toBe("ready");
    expect(calls).toHaveLength(1);

    finish();
    await board.settled(busy.id, "completed");
    expect((await board.taskOf(first.id))?.state).toBe("completed");
    expect(calls.map(({ input }) => input.taskId)).toEqual([first.id, busy.id]);
  });

  it("waits idle without working and wakes on new work through claim-and-wait alone", async () => {
    board.intercept(({ method, path, query }) =>
      (method === "GET" &&
        path === "/events" &&
        (Number(query.get("wait") ?? 0) > 0 || query.has("label"))) ||
      (method === "GET" && path === "/tasks")
        ? new Response("not how the worker finds work", { status: 503 })
        : undefined,
    );
    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls).toHaveLength(0);

    const { id } = await board.admit();
    await board.settled(id, "completed");
    expect(calls).toHaveLength(1);
  });
});

describe("work the worker refuses", () => {
  it("never claims the trusted producer's tasks of another kind, even referenced directly", async () => {
    const { id } = await board.admit(board.producer, { kind: "review" });
    const { analysis, calls } = recordingBuild(board.producer);
    const worker = board.start(analysis, { claimWaitSeconds: 1 });

    await new Promise((resolve) => setTimeout(resolve, 300));
    const untouched = async () => {
      const task = await board.taskOf(id);
      expect(task?.state).toBe("ready");
      expect(task?.epoch).toBe(0);
      expect(calls).toHaveLength(0);
    };
    await untouched();
    expect(await worker.consider(id)).toEqual({
      outcome: "denied",
      reason: "not labelled kind=build",
    });
    await untouched();
  });

  it("re-checks trust on every claim: another profile of the producer's principal is claimed, released and logged", async () => {
    const { id } = await board.admit(board.outsider);
    const { analysis, calls } = recordingBuild(board.producer);
    const lines: string[] = [];
    board.start(analysis, { log: (line) => lines.push(line) });

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.startsWith(`task ${id} released:`)),
    );
    expect(logged.find((line) => line.startsWith(`task ${id} released:`))).toMatch(
      /producer .* not the trusted/,
    );
    const task = await board.taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.epoch).toBe(1);
    expect(calls).toHaveLength(0);
    expect((await board.producer.thread(id)).replies).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await board.taskOf(id))?.epoch).toBe(1);
  });
});

describe("losing the claim", () => {
  it("stops the attempt when renewals keep failing until the lease runs out, accepting nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async ({ signal }) => {
      await aborted(signal);
      return { text: "too late" };
    });
    board.start(analysis, { renewIntervalMs: 50 });
    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    let renewals = 0;
    board.intercept(({ path }) => {
      if (!path.endsWith("/renew")) return undefined;
      renewals += 1;
      return new Response("Board unavailable", { status: 503 });
    });
    await until(
      async () => renewals,
      (count) => count >= 2,
    );
    expect(calls[0]?.input.signal.aborted).toBe(false);

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const reason = await aborted(calls[0]?.input.signal as AbortSignal);
    board.intercept(null);
    await until(
      async () => calls.length,
      (count) => count === 2,
    );

    expect(String(reason)).toMatch(/lease/);
    expect(calls[1]?.input.attemptId).not.toBe(calls[0]?.input.attemptId);
    expect((await board.taskOf(id))?.result).toBeNull();
    expect(await board.stored(id)).toEqual([]);
  });

  it("leaves a result stored just before a takeover unaccepted by its stale owner; only a later valid owner accepts it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const stale = recordingBuild(board.producer);
    const other = (await board.workerProcess()).board;
    let takenOver: number | undefined;
    board.intercept(async ({ path }) => {
      if (!path.endsWith(`/tasks/${id}/complete`)) return undefined;
      board.intercept(null);
      vi.setSystemTime(Date.now() + PAST_LEASE_MS);
      takenOver = (await other.tasks.claim(id, { lease: 300 })).epoch;
      return undefined;
    });
    const staleWorker = board.start(stale.analysis, { findWork: false });
    const outcome = await staleWorker.consider(id);

    expect(outcome.outcome).toBe("claim-lost");
    expect(takenOver).toBe(2);
    const storedByStale = await board.stored(id);
    expect(storedByStale).toHaveLength(1);
    expect((await board.taskOf(id))?.result).toBeNull();

    await staleWorker.stop();
    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const later = recordingBuild(board.producer);
    board.start(later.analysis, { board: (await board.workerProcess()).board });
    const task = await board.settled(id, "completed");
    const completion = parseCompletion(task?.result);
    expect(task?.epoch).toBe(3);
    expect(completion.attemptId).toBe(stale.calls[0]?.input.attemptId);
    expect(completion.artifact.message).toBe(storedByStale[0]?.id);
    expect(later.calls).toHaveLength(0);
  });

  it("stores no result once the worker stops between renewing and storing", async () => {
    const { id } = await board.admit();
    const { analysis } = recordingBuild(board.producer);
    let stopping: Promise<void> | undefined;
    board.intercept(async ({ method, path }) => {
      if (method !== "POST" || path !== "/attachments") return undefined;
      board.intercept(null);
      stopping = worker.stop();
      await board.settled(id, "ready");
      return undefined;
    });
    const worker = board.start(analysis, { findWork: false });
    const outcome = await worker.consider(id);
    await stopping;

    expect(outcome.outcome).toBe("claim-lost");
    expect((await board.taskOf(id))?.state).toBe("ready");
    expect(await board.stored(id)).toEqual([]);
  });

  it("never accepts a result that landed after its claim was released, even before the lease ran out", async () => {
    const { id } = await board.admit();
    const stale = recordingBuild(board.producer);
    let uploaded = false;
    board.intercept(async ({ method, path }) => {
      if (method === "POST" && path === "/attachments") uploaded = true;
      if (!uploaded || method !== "POST" || path !== "/messages") return undefined;
      board.intercept(null);
      void staleWorker.stop();
      await board.settled(id, "ready");
      return undefined;
    });
    const staleWorker = board.start(stale.analysis, { findWork: false });
    expect((await staleWorker.consider(id)).outcome).toBe("claim-lost");
    await staleWorker.stop();
    const [late] = await board.stored(id);
    expect(late).toBeDefined();

    const recovered = recordingBuild(board.producer);
    board.start(recovered.analysis, { board: (await board.workerProcess()).board });
    const task = await board.settled(id, "completed");

    expect(recovered.calls).toHaveLength(1);
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(recovered.calls[0]?.input.attemptId);
    expect(completion.artifact.message).not.toBe(late?.id);
  });

  it("gives racing worker processes one owner: one attempt runs, one result is accepted", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer);
    const handles = [
      board.worker,
      (await board.workerProcess()).board,
      (await board.workerProcess()).board,
    ];
    const racers = handles.map((handle) =>
      board.start(analysis, { board: handle, findWork: false }),
    );
    const outcomes = await Promise.all(racers.map((racer) => racer.consider(id)));

    expect(outcomes.filter((outcome) => outcome.outcome === "completed")).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const task = await board.taskOf(id);
    expect(task?.state).toBe("completed");
    const completion = parseCompletion(task?.result);
    expect(completion.attemptId).toBe(calls[0]?.input.attemptId);
    expect((await board.stored(id)).map((reply) => reply.id)).toEqual([
      completion.artifact.message,
    ]);
  });

  it("lets another process take over once the lease ran out; the stale one cannot accept or overwrite", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    let finishStale: () => void = () => {};
    const stale = recordingBuild(board.producer, async () => {
      await new Promise<void>((resolve) => (finishStale = resolve));
      return { text: "built by the stale process" };
    });
    const staleWorker = board.start(stale.analysis, { renewIntervalMs: 3_600_000 });
    await until(
      async () => stale.calls.length,
      (count) => count === 1,
    );

    vi.setSystemTime(Date.now() + PAST_LEASE_MS);
    const taker = recordingBuild(board.producer, async () => ({ text: "built by the taker" }));
    board.start(taker.analysis, { board: (await board.workerProcess()).board });
    const completed = await board.settled(id, "completed");
    finishStale();
    await staleWorker.idle();

    const after = await board.taskOf(id);
    expect(after?.state).toBe("completed");
    expect(after?.result).toBe(completed?.result);
    const completion = parseCompletion(after?.result);
    expect(completion.attemptId).toBe(taker.calls[0]?.input.attemptId);
    expect(completion.attemptId).not.toBe(stale.calls[0]?.input.attemptId);
    const stored = await board.stored(id);
    expect(stored.map((reply) => reply.id)).toEqual([completion.artifact.message]);
    expect(stored[0]?.text).toContain("built by the taker");
    expect(stale.calls[0]?.input.signal.aborted).toBe(true);
  });

  it("does not accept a result finished after the claim was lost", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      await board.producer.tasks.cancel(input.taskId, "no longer needed");
      return built(input);
    });
    const worker = board.start(analysis);

    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    await worker.idle();

    const task = await board.taskOf(id);
    expect(task?.state).toBe("canceled");
    expect(task?.result).toBeNull();
    expect(await board.stored(id)).toEqual([]);
  });
});
