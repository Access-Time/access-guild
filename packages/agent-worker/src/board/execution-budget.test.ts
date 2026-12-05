import type { Board } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BuildBoard, PAST_LEASE_MS, startBuildBoard } from "../../testing/build-board.ts";
import { built, parseCompletion, recordingBuild } from "../../testing/build-task.ts";
import type { Fault } from "../../testing/local-board.ts";
import { aborted, until } from "../../testing/worker-harness.ts";
import { AttemptError } from "./attempt.ts";

let board: BuildBoard;

beforeEach(async () => {
  board = await startBuildBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  await board.close();
});

interface Evidence {
  verdict: string;
  cause: string;
  attempts: { attemptId: string; sessions: string[]; cause?: string; outcome: string }[];
  attemptsOmitted?: number;
}

const incompleteEvidence = async (id: string) =>
  (await board.records(id, "build-incomplete"))[0] as Evidence | undefined;

const texts = async (id: string) => (await board.workerReplies(id)).map((reply) => reply.text);

describe("transient failures", () => {
  it("retries in a fresh attempt and completes when a later attempt finishes", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (calls.length === 1) throw new Error("model call timed out");
      return built(input);
    });
    board.start(analysis);

    const task = await board.settled(id, "completed");

    expect(calls).toHaveLength(2);
    const [first, second] = calls.map((call) => call.input.attemptId);
    expect(first).not.toBe(second);
    expect(parseCompletion(task?.result).attemptId).toBe(second);
    expect((await texts(id)).join("\n")).toContain("model call timed out");
  });
});

describe("execution that cannot finish", () => {
  it("fails the task after two transient retries, keeping INCOMPLETE evidence and sessions", async () => {
    const { id, request } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async ({ recordSession }) => {
      recordSession(`ses_${calls.length}`);
      throw new Error("provider answered 502");
    });
    board.start(analysis);

    const task = await board.settled(id, "failed");

    expect(calls).toHaveLength(3);
    expect(task?.result).toBeNull();
    expect(task?.reason).toMatch(/3 attempts/);
    expect(task?.reason).toMatch(/INCOMPLETE/);
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({
      verdict: "INCOMPLETE",
      cause: "retries",
      taskId: id,
      spec: request.spec,
      version: request.version,
    });
    expect(evidence?.attempts.map((run) => run.attemptId)).toEqual(
      calls.map((call) => call.input.attemptId),
    );
    expect(evidence?.attempts.map((run) => run.sessions)).toEqual([
      ["ses_1"],
      ["ses_2"],
      ["ses_3"],
    ]);
    expect(evidence?.attempts[2]?.cause).toMatch(/502/);
    expect(await board.stored(id)).toHaveLength(0);
  });

  it("keeps INCOMPLETE evidence readable however long it grows, so reopening starts a new budget", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (calls.length > 30) return built(input);
      input.recordSession(`ses_${calls.length}_${"s".repeat(40)}`);
      throw new Error(`provider answered 502: ${"upstream detail ".repeat(40)}`);
    });
    board.start(analysis, { transientRetries: 29 });
    await board.settled(id, "failed");

    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "retries", taskId: id });
    expect((evidence?.attempts.length ?? 0) + (evidence?.attemptsOmitted ?? 0)).toBe(30);
    expect(evidence?.attempts.at(-1)?.attemptId).toBe(calls[29]?.input.attemptId);
    expect((await texts(id)).every((text) => text.length <= 10_000)).toBe(true);

    await board.producer.tasks.reopen(id);
    const task = await board.settled(id, "completed");
    expect(calls).toHaveLength(31);
    expect(parseCompletion(task?.result).attemptId).toMatch(/-a1$/);
  }, 30_000);

  it("keeps attempt records within a Board message when one attempt started very many sessions", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async ({ recordSession }) => {
      for (let n = 0; n < 300; n++) recordSession(`ses_${n}_${"s".repeat(40)}`);
      throw new Error("provider answered 502");
    });
    board.start(analysis, { transientRetries: 0 });
    await board.settled(id, "failed");

    expect((await texts(id)).every((text) => text.length <= 10_000)).toBe(true);
    const ended = (await board.records(id, "build-attempt-ended")) as {
      sessions: string[];
      sessionsOmitted?: number;
    }[];
    expect(ended).toEqual([
      expect.objectContaining({ attemptId: calls[0]?.input.attemptId, outcome: "transient" }),
    ]);
    expect(ended[0]?.sessions.at(-1)).toBe(`ses_299_${"s".repeat(40)}`);
    expect((ended[0]?.sessions.length ?? 0) + (ended[0]?.sessionsOmitted ?? 0)).toBe(300);
    expect(await incompleteEvidence(id)).toMatchObject({ verdict: "INCOMPLETE", cause: "retries" });
  }, 30_000);

  it("retries a result the contract rejects, storing none, and fails only when no attempt produces a valid one", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async () => ({ text: "" }));
    board.start(analysis);

    const task = await board.settled(id, "failed");
    expect(calls).toHaveLength(3);
    expect(task?.reason).toMatch(/invalid artifact/);
    expect(await board.stored(id)).toEqual([]);
  });

  it("stops the attempt at the deadline and fails the task as INCOMPLETE without retrying", async () => {
    const { id } = await board.admit();
    let reason: unknown;
    const { analysis, calls } = recordingBuild(
      board.producer,
      async ({ signal, recordSession }) => {
        recordSession("ses_stuck");
        reason = await aborted(signal);
        return { text: "too late" };
      },
    );
    board.start(analysis, { deadlineMs: 300 });

    const task = await board.settled(id, "failed");

    expect(String(reason)).toMatch(/deadline/);
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/deadline/);
    expect(task?.result).toBeNull();
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "deadline" });
    expect(evidence?.attempts).toEqual([
      expect.objectContaining({ outcome: "deadline", sessions: ["ses_stuck"] }),
    ]);
  });
});

describe("the deadline while accepting a result", () => {
  it("settles the task as INCOMPLETE when the deadline passes while the result is being stored", async () => {
    const { id } = await board.admit();
    board.intercept(async ({ method, path }) => {
      if (method !== "POST" || path !== "/attachments") return undefined;
      board.intercept(null);
      await new Promise((resolve) => setTimeout(resolve, 800));
      return undefined;
    });
    const { analysis, calls } = recordingBuild(board.producer);
    const outcome = await board.start(analysis, { deadlineMs: 400, findWork: false }).consider(id);

    expect(outcome.outcome).toBe("failed");
    const task = await board.taskOf(id);
    expect(task?.state).toBe("failed");
    expect(task?.reason).toMatch(/deadline/);
    expect(task?.result).toBeNull();
    expect(calls).toHaveLength(1);
    expect(await board.records(id, "build-attempt-ended")).toEqual([
      expect.objectContaining({ attemptId: calls[0]?.input.attemptId, outcome: "deadline" }),
    ]);
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "deadline" });
    expect(evidence?.attempts).toEqual([expect.objectContaining({ outcome: "deadline" })]);
    expect(await board.stored(id)).toEqual([]);
  });
});

describe("bounds survive recovery", () => {
  async function interruptedProcess(handle: Board) {
    const { analysis, calls } = recordingBuild(board.producer, async ({ signal }) => {
      await aborted(signal);
      return { text: "too late" };
    });
    const worker = board.start(analysis, { board: handle });
    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    await worker.stop();
    return calls[0]?.input.attemptId;
  }
  const anotherProcess = async () => (await board.workerProcess()).board;

  it("keeps a spent budget when the claim ends before the task could be failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const spent = recordingBuild(board.producer, async () => {
      throw new Error("provider answered 502");
    });
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== `/tasks/${id}/fail`) return undefined;
      board.intercept(null);
      vi.setSystemTime(Date.now() + PAST_LEASE_MS);
      return undefined;
    });
    const worker = board.start(spent.analysis, { transientRetries: 1, findWork: false });
    expect((await worker.consider(id)).outcome).toBe("claim-lost");
    expect((await board.taskOf(id))?.state).not.toBe("failed");

    board.start(spent.analysis, { transientRetries: 1 });
    const task = await board.settled(id, "failed");
    expect(task?.epoch).toBe(2);
    expect(spent.calls).toHaveLength(2);
    expect(task?.reason).toMatch(/2 attempts/);
  });

  it("re-establishes ownership before recording an attempt's end", async () => {
    const { id } = await board.admit();
    const { analysis } = recordingBuild(board.producer, async () => {
      board.intercept(({ method, path }) =>
        method === "POST" && path === `/tasks/${id}/renew`
          ? Response.json(
              { error: { code: "claim_lost", message: "this claim is over" } },
              { status: 409 },
            )
          : undefined,
      );
      throw new Error("provider answered 502");
    });
    const outcome = await board.start(analysis, { findWork: false }).consider(id);

    expect(outcome.outcome).toBe("claim-lost");
    expect(await board.records(id, "build-attempt-ended")).toHaveLength(0);
  });

  it("continues the retry count of earlier processes instead of resetting it", async () => {
    const { id } = await board.admit();
    const interrupted = [
      await interruptedProcess(board.worker),
      await interruptedProcess(await anotherProcess()),
      await interruptedProcess(await anotherProcess()),
    ];
    expect(interrupted.map((attemptId) => attemptId?.replace(/^.*-a/, "a"))).toEqual([
      "a1",
      "a2",
      "a3",
    ]);

    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "failed");

    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/3 attempts/);
    const evidence = await incompleteEvidence(id);
    expect(evidence?.attempts.map((run) => run.attemptId)).toEqual(interrupted);
    expect(evidence?.attempts.every((run) => run.outcome === "interrupted")).toBe(true);
  });

  it("keeps the elapsed execution budget across processes: a later process does not restart the budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    await interruptedProcess(board.worker);

    vi.setSystemTime(Date.now() + 21 * 60_000);
    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis, { board: await anotherProcess() });
    const task = await board.settled(id, "failed");

    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/deadline of 20 minutes/);
    expect((await incompleteEvidence(id))?.cause).toBe("deadline");
  });

  it("ignores attempt records someone else wrote in the task thread", async () => {
    const { id } = await board.admit();
    const forged = (n: number) =>
      [
        "```build-attempt",
        JSON.stringify({
          attemptId: `build-${id}-e1-a${n}`,
          startedAt: "2020-01-01T00:00:00.000Z",
          budgetStartedAt: "2020-01-01T00:00:00.000Z",
        }),
        "```",
      ].join("\n");
    for (const n of [1, 2, 3]) await board.producer.reply(id, { text: forged(n), noSync: true });

    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis);

    await board.settled(id, "completed");
    expect(calls).toHaveLength(1);
  });

  it("reads a long task thread to its end, records past its first page included", async () => {
    const { id } = await board.admit();
    for (let n = 0; n < 220; n++) {
      await board.producer.reply(id, { text: `discussion ${n}`, noSync: true });
    }
    for (let n = 0; n < 3; n++) await interruptedProcess(await anotherProcess());
    board.intercept(async ({ method, path, forward }) => {
      if (method !== "GET" || path !== `/messages/${id}`) return undefined;
      const { cursor: _, ...page } = (await (await forward()).json()) as Record<string, unknown>;
      return Response.json(page);
    });
    const { analysis, calls } = recordingBuild(board.producer);
    board.start(analysis, { board: await anotherProcess() });

    const task = await board.settled(id, "failed");
    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/3 attempts/);
  }, 30_000);
});

describe("failures only the operator can fix", () => {
  it("fails at once on a configuration failure", async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async () => {
      throw new AttemptError("config", "Builder operator key is empty");
    });
    board.start(analysis);

    const task = await board.settled(id, "failed");
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/^config: Builder operator key is empty/);
  });

  it("fails only the task whose repository access is refused, and goes on claiming other work", async () => {
    const first = await board.admit();
    let refuse = true;
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (refuse) {
        refuse = false;
        throw new AttemptError(
          "access-refused",
          "Repository access refused: bridge refused repository access (403: acme/web is not an enabled repository)",
        );
      }
      return built(input);
    });
    const worker = board.start(analysis);

    const task = await board.settled(first.id, "failed");
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/^access-refused: .*not an enabled repository/);
    expect(await incompleteEvidence(first.id)).toMatchObject({
      verdict: "INCOMPLETE",
      cause: "access-refused",
    });

    const second = await board.admit();
    await worker.idle();
    await board.settled(second.id, "completed");
    expect(calls).toHaveLength(2);
  });
});

describe("questions for a person", () => {
  it("blocks the task with the question and evidence instead of guessing or retrying", async () => {
    const { id } = await board.admit();
    const question = "The spec names a private target the builder cannot reach: grant access?";
    const { analysis, calls } = recordingBuild(board.producer, async ({ recordSession }) => {
      recordSession("ses_question");
      throw new AttemptError("needs-input", question);
    });
    board.start(analysis);

    const task = await board.settled(id, "blocked");

    expect(calls).toHaveLength(1);
    expect(task?.blocked).toEqual({ kind: "needs_input", reason: question });
    expect(task?.result).toBeNull();
    const written = (await texts(id)).join("\n");
    expect(written).toContain(question);
    expect(written).toContain("ses_question");
  });
});

describe("a settlement whose build-settled record never landed", () => {
  function repliesDownAfter(id: string, verb: "block" | "fail") {
    let settledOnBoard = false;
    let gaveUp: () => void = () => {};
    const givenUp = new Promise<void>((resolve) => (gaveUp = resolve));
    board.intercept(({ method, path }) => {
      if (method === "POST" && path === `/tasks/${id}/${verb}`) settledOnBoard = true;
      else if (settledOnBoard && method === "POST" && path === "/messages") {
        return new Response("unavailable", { status: 503 });
      }
      return undefined;
    });
    return {
      log: (line: string) => {
        if (process.env.DEBUG_WORKER) console.log(line);
        if (line.includes("settlement not recorded")) gaveUp();
      },
      restored: givenUp.then(() => board.intercept(null)),
    };
  }
  const settledRecords = (id: string) => board.records(id, "build-settled");
  const attemptRecords = (id: string) => board.records(id, "build-attempt");
  function nextFailRefused(id: string, then: Fault | null = null) {
    let refused: () => void = () => {};
    const done = new Promise<void>((resolve) => (refused = resolve));
    board.intercept(async ({ method, path, forward }) => {
      if (method !== "POST" || path !== `/tasks/${id}/fail`) return undefined;
      board.intercept(then);
      vi.setSystemTime(Date.now() + PAST_LEASE_MS);
      const response = await forward();
      refused();
      return response;
    });
    return done;
  }
  const incompleteRecords = (id: string, count: number) =>
    until(
      async () => (await board.records(id, "build-incomplete")).length,
      (found) => found >= count,
    );

  it("works with a new budget after a person answers and unblocks, even past the old deadline", {
    timeout: 20_000,
  }, async () => {
    const { id } = await board.admit();
    const answered: boolean[] = [];
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      const { replies } = await board.producer.thread(input.taskId, {
        after: input.taskId,
        limit: 200,
      });
      answered.push(replies.some((reply) => reply.text === "Build for linux."));
      if (calls.length === 1) throw new AttemptError("needs-input", "Which target platform?");
      return built(input);
    });
    const outage = repliesDownAfter(id, "block");
    board.start(analysis, { deadlineMs: 400, log: outage.log });
    await board.settled(id, "blocked");
    await outage.restored;
    expect(await settledRecords(id)).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 600));
    await board.producer.reply(id, { text: "Build for linux.", noSync: true });
    await board.producer.tasks.unblock(id);
    const task = await board.settled(id, "completed");

    expect(answered).toEqual([false, true]);
    expect(parseCompletion(task?.result).attemptId).toBe(calls[1]?.input.attemptId);
    expect(calls[1]?.input.attemptId).toMatch(/-e2-a1$/);
    expect((await attemptRecords(id)).at(-1)).toMatchObject({
      previousBudget: { endedBy: "task.unblocked" },
    });
  });

  it("works with a new budget after a person reopens the failed task", {
    timeout: 20_000,
  }, async () => {
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (calls.length === 1) throw new Error("provider answered 502");
      return built(input);
    });
    const outage = repliesDownAfter(id, "fail");
    board.start(analysis, { transientRetries: 0, log: outage.log });
    await board.settled(id, "failed");
    await outage.restored;
    expect(await settledRecords(id)).toHaveLength(0);

    await board.producer.tasks.reopen(id);
    const task = await board.settled(id, "completed");

    expect(calls).toHaveLength(2);
    expect(parseCompletion(task?.result).attemptId).toMatch(/-e2-a1$/);
    expect(await attemptRecords(id)).toEqual([
      expect.not.objectContaining({ previousBudget: expect.anything() }),
      expect.objectContaining({ previousBudget: { endedBy: "task.reopened" } }),
    ]);
  });

  it("keeps the latest budget when an earlier one was reopened and the latest settlement was refused", {
    timeout: 20_000,
  }, async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async () => {
      throw new Error("provider answered 502");
    });
    const outage = repliesDownAfter(id, "fail");
    board.start(analysis, { transientRetries: 0, log: outage.log });
    await board.settled(id, "failed");
    await outage.restored;
    const failRefused = nextFailRefused(id);
    await board.producer.tasks.reopen(id);
    await incompleteRecords(id, 2);
    await failRefused;

    const task = await until(
      () => board.taskOf(id),
      (state) => state?.state === "failed" && (state.epoch ?? 0) >= 3,
    );
    expect(task?.reason).toMatch(/^1 attempts/);
    expect(calls).toHaveLength(2);
    expect(await attemptRecords(id)).toEqual([
      expect.objectContaining({ attemptId: calls[0]?.input.attemptId }),
      expect.objectContaining({
        attemptId: calls[1]?.input.attemptId,
        previousBudget: { endedBy: "task.reopened" },
      }),
    ]);
  });

  it("decides nothing while Board's feed answers an error other than an expired cursor", {
    timeout: 20_000,
  }, async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async () => {
      throw new Error("provider answered 502");
    });
    const failRefused = nextFailRefused(id, ({ method, path, query }) =>
      method === "GET" && path === "/events" && query.has("after")
        ? Response.json(
            { error: { code: "invalid_request", message: "bad read" } },
            { status: 400 },
          )
        : undefined,
    );
    const worker = board.start(analysis, { transientRetries: 0, releasedBackoffMs: 1_000 });
    await incompleteRecords(id, 1);
    await failRefused;
    const refused = await until(
      () => board.taskOf(id),
      (task) => (task?.epoch ?? 0) >= 2 && task?.state === "ready",
    );
    expect(calls).toHaveLength(1);
    expect(await worker.consider(id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/unreadable/),
    });
    expect((await board.taskOf(id))?.epoch).toBe(refused?.epoch);

    board.intercept(null);
    await board.settled(id, "failed");
    expect(calls).toHaveLength(1);
  });

  it("ends the budget at evidence older than the feed keeps, as Board's expired cursor says", {
    timeout: 20_000,
  }, async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await board.admit();
    const { analysis, calls } = recordingBuild(board.producer, async (input) => {
      if (calls.length === 1) throw new Error("provider answered 502");
      return built(input);
    });
    const failRefused = nextFailRefused(id, ({ method, path }) =>
      method === "GET" && path === "/events"
        ? Response.json(
            { error: { code: "cursor_expired", message: "this cursor is past retention" } },
            { status: 410 },
          )
        : undefined,
    );
    board.start(analysis, { transientRetries: 0 });
    await incompleteRecords(id, 1);
    await failRefused;

    await board.settled(id, "completed");
    expect(calls).toHaveLength(2);
    expect((await attemptRecords(id)).at(-1)).toMatchObject({
      previousBudget: { endedBy: "cursor_expired" },
    });
  });
});
