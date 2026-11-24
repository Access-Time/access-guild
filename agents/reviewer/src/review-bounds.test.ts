import { parseReviewResult } from "@access-guild/contracts/review-report";
import type { Board, MessageView } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ReviewAnalysis,
  ReviewAnalysisError,
  type ReviewWorker,
  type ReviewWorkerOptions,
  startReviewWorker,
} from "./review-worker.ts";
import {
  admitReviewTask,
  type LocalBoard,
  REVIEWER_PRINCIPAL,
  startLocalBoard,
} from "./test-support/local-board.ts";
import { aborted, failingReview, recordingAnalysis, until } from "./test-support/worker-harness.ts";

const REVIEWER_ACTOR = `${REVIEWER_PRINCIPAL}+reviewer`;

let board: LocalBoard;
let workers: ReviewWorker[] = [];

beforeEach(async () => {
  board = await startLocalBoard();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const worker of workers) await worker.stop();
  workers = [];
  await board.close();
});

/** A reviewer process; `board` is another process of the same reviewer when given. */
function start(
  analysis: ReviewAnalysis,
  options: Partial<Omit<ReviewWorkerOptions, "analysis">> = {},
) {
  const worker = startReviewWorker({
    board: board.reviewer,
    channel: "review",
    trustedProducer: board.principals.bridge,
    analysis,
    log: process.env.DEBUG_WORKER ? (line) => console.log(line) : () => {},
    retryDelayMs: 0,
    ...options,
  });
  workers.push(worker);
  return worker;
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;
const reviewerReplies = async (id: string): Promise<MessageView[]> =>
  (await board.bridge.thread(id)).replies.filter((reply) => reply.by.actor === REVIEWER_ACTOR);
const settled = (id: string, state: string) =>
  until(
    () => taskOf(id),
    (task) => task?.state === state,
  );

/** The INCOMPLETE evidence the reviewer leaves on a task it could not finish. */
async function incompleteEvidence(id: string) {
  const texts = (await reviewerReplies(id)).map((reply) => reply.text);
  const block = texts
    .map((text) => text.match(/```review-incomplete\n([\s\S]*?)\n```/)?.[1])
    .find((found) => found !== undefined);
  return block === undefined ? undefined : JSON.parse(block);
}

describe("transient failures", () => {
  it("retries in a fresh attempt and completes when a later attempt finishes", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (calls.length === 1) throw new Error("model call timed out");
      return failingReview;
    });
    start(analysis);

    const task = await settled(id, "completed");

    expect(calls).toHaveLength(2);
    const [first, second] = calls.map((call) => call.input.attemptId);
    expect(first).not.toBe(second);
    expect(parseReviewResult(task?.result ?? "").attemptId).toBe(second);
    const texts = (await reviewerReplies(id)).map((reply) => reply.text).join("\n");
    expect(texts).toContain("model call timed out");
  });
});

describe("execution that cannot finish", () => {
  it("fails the task after two transient retries, keeping INCOMPLETE evidence and sessions", async () => {
    const { id, request } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ recordSession }) => {
      recordSession(`ses_${calls.length}`);
      throw new Error("provider answered 502");
    });
    start(analysis);

    const task = await settled(id, "failed");

    expect(calls).toHaveLength(3);
    expect(task?.result).toBeNull();
    expect(task?.reason).toMatch(/3 attempts/);
    expect(task?.reason).toMatch(/INCOMPLETE/);
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({
      verdict: "INCOMPLETE",
      cause: "retries",
      taskId: id,
      requestId: request.requestId,
      pullRequest: { headSha: request.pullRequest.head.sha },
    });
    expect(evidence.attempts.map((run: { attemptId: string }) => run.attemptId)).toEqual(
      calls.map((call) => call.input.attemptId),
    );
    expect(evidence.attempts.map((run: { sessions: string[] }) => run.sessions)).toEqual([
      ["ses_1"],
      ["ses_2"],
      ["ses_3"],
    ]);
    expect(evidence.attempts[2].cause).toMatch(/502/);
    const stored = (await reviewerReplies(id)).filter((reply) => reply.attachments.length > 0);
    expect(stored).toHaveLength(0);
  });

  it("keeps INCOMPLETE evidence readable however long it grows, so reopening starts a new budget", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ recordSession }) => {
      if (calls.length > 30) return failingReview;
      recordSession(`ses_${calls.length}_${"s".repeat(40)}`);
      throw new Error(`provider answered 502: ${"upstream detail ".repeat(40)}`);
    });
    start(analysis, { transientRetries: 29, scanIntervalMs: 100 });
    await settled(id, "failed");

    // Far more than a Board message holds, yet the record still parses whole.
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "retries", taskId: id });
    // The latest attempts are kept; older ones are counted rather than listed.
    expect(evidence.attempts.length + (evidence.attemptsOmitted ?? 0)).toBe(30);
    expect(evidence.attempts.at(-1).attemptId).toBe(calls[29]?.input.attemptId);
    expect((await reviewerReplies(id)).every((reply) => reply.text.length <= 10_000)).toBe(true);

    await board.bridge.tasks.reopen(id);
    const task = await settled(id, "completed");
    expect(calls).toHaveLength(31);
    expect(parseReviewResult(task?.result ?? "").attemptId).toMatch(/-a1$/);
  }, 30_000);

  it("keeps attempt records within a Board message when one attempt started very many sessions", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ recordSession }) => {
      for (let n = 0; n < 300; n++) recordSession(`ses_${n}_${"s".repeat(40)}`);
      throw new Error("provider answered 502");
    });
    start(analysis, { transientRetries: 0 });
    await settled(id, "failed");

    const texts = (await reviewerReplies(id)).map((reply) => reply.text);
    expect(texts.every((text) => text.length <= 10_000)).toBe(true);
    const ended = texts
      .map((text) => text.match(/```review-attempt-ended\n([\s\S]*?)\n```$/)?.[1])
      .filter((body) => body !== undefined)
      .map((body) => JSON.parse(body as string));
    expect(ended).toEqual([
      expect.objectContaining({ attemptId: calls[0]?.input.attemptId, outcome: "transient" }),
    ]);
    // The latest sessions are kept; earlier ones are counted, and each has its own record.
    expect(ended[0].sessions.at(-1)).toBe(`ses_299_${"s".repeat(40)}`);
    expect(ended[0].sessions.length + (ended[0].sessionsOmitted ?? 0)).toBe(300);
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "retries" });
  }, 30_000);

  it("retries a report the contract rejects, and fails only when no attempt produces a valid one", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => ({
      ...failingReview,
      findings: [],
    }));
    start(analysis);

    const task = await settled(id, "failed");
    expect(calls).toHaveLength(3);
    expect(task?.reason).toMatch(/invalid report/);
  });

  it("stops the attempt at the review deadline and fails the task as INCOMPLETE without retrying", async () => {
    const { id } = await admitReviewTask(board.bridge);
    let reason: unknown;
    const { analysis, calls } = recordingAnalysis(
      board.bridge,
      async ({ signal, recordSession }) => {
        recordSession("ses_stuck");
        reason = await aborted(signal);
        // A model that keeps going regardless: its output must still not be accepted.
        return failingReview;
      },
    );
    start(analysis, { deadlineMs: 300 });

    const task = await settled(id, "failed");

    expect(String(reason)).toMatch(/deadline/);
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/deadline/);
    expect(task?.result).toBeNull();
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "deadline" });
    expect(evidence.attempts).toEqual([
      expect.objectContaining({ outcome: "deadline", sessions: ["ses_stuck"] }),
    ]);
  });
});

describe("the deadline while accepting a report", () => {
  it("settles the task as INCOMPLETE when the deadline passes while the report is being stored", async () => {
    const { id } = await admitReviewTask(board.bridge);
    board.intercept(async ({ method, path }) => {
      if (method !== "POST" || path !== "/attachments") return undefined;
      board.intercept(null);
      // Storing stalls past the review deadline.
      await new Promise((resolve) => setTimeout(resolve, 800));
      return undefined;
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const outcome = await start(analysis, {
      deadlineMs: 400,
      scanIntervalMs: 3_600_000,
    }).consider(id);

    expect(outcome.outcome).toBe("failed");
    const task = await taskOf(id);
    expect(task?.state).toBe("failed");
    expect(task?.reason).toMatch(/deadline/);
    expect(task?.result).toBeNull();
    expect(calls).toHaveLength(1);
    const ended = (await reviewerReplies(id))
      .map((reply) => reply.text.match(/```review-attempt-ended\n([\s\S]*?)\n```/)?.[1])
      .filter((body) => body !== undefined)
      .map((body) => JSON.parse(body as string));
    expect(ended).toEqual([
      expect.objectContaining({ attemptId: calls[0]?.input.attemptId, outcome: "deadline" }),
    ]);
    const evidence = await incompleteEvidence(id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "deadline" });
    expect(evidence.attempts).toEqual([expect.objectContaining({ outcome: "deadline" })]);
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
  });
});

describe("bounds survive recovery", () => {
  /** A process that claims the task, starts reasoning, then shuts down mid-attempt. */
  async function interruptedProcess(handle: Board) {
    const { analysis, calls } = recordingAnalysis(board.bridge, ({ signal }) =>
      aborted(signal).then(() => failingReview),
    );
    const reviewer = start(analysis, { board: handle });
    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    await reviewer.stop();
    return calls[0]?.input.attemptId;
  }

  it("keeps a spent budget when the claim ends before the task could be failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    const spent = recordingAnalysis(board.bridge, async () => {
      throw new Error("provider answered 502");
    });
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== `/tasks/${id}/fail`) return undefined;
      board.intercept(null);
      // The INCOMPLETE evidence is on the task; the process stalls past its lease before failing.
      vi.setSystemTime(Date.now() + 6 * 60_000);
      return undefined;
    });
    const worker = start(spent.analysis, { transientRetries: 1, scanIntervalMs: 3_600_000 });
    expect((await worker.consider(id)).outcome).toBe("claim-lost");
    expect((await taskOf(id))?.state).not.toBe("failed");

    // The task was never failed, so its budget is still spent, not reset by the evidence: the
    // next claim fails it without reviewing again.
    await worker.discover();
    const task = await settled(id, "failed");
    expect(task?.epoch).toBe(2);
    expect(spent.calls).toHaveLength(2);
    expect(task?.reason).toMatch(/2 attempts/);
  });

  it("re-establishes ownership before recording an attempt's end", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis } = recordingAnalysis(board.bridge, async () => {
      // The lease runs out and another process holds the task before this attempt ends.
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
    const outcome = await start(analysis, { scanIntervalMs: 3_600_000 }).consider(id);

    expect(outcome.outcome).toBe("claim-lost");
    const ended = (await reviewerReplies(id)).filter((reply) =>
      reply.text.includes("```review-attempt-ended"),
    );
    expect(ended).toHaveLength(0);
  });

  it("continues the retry count of earlier processes instead of resetting it", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const interrupted = [
      await interruptedProcess(board.reviewer),
      await interruptedProcess(board.reviewerProcess()),
      await interruptedProcess(board.reviewerProcess()),
    ];
    expect(interrupted.map((attemptId) => attemptId?.replace(/^.*-a/, "a"))).toEqual([
      "a1",
      "a2",
      "a3",
    ]);

    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, { board: board.reviewerProcess() });
    const task = await settled(id, "failed");

    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/3 attempts/);
    const evidence = await incompleteEvidence(id);
    expect(evidence.attempts.map((run: { attemptId: string }) => run.attemptId)).toEqual(
      interrupted,
    );
    expect(
      evidence.attempts.every((run: { outcome: string }) => run.outcome === "interrupted"),
    ).toBe(true);
  });

  it("keeps the elapsed execution budget across processes: a later process does not restart the budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    await interruptedProcess(board.reviewer);

    vi.setSystemTime(Date.now() + 21 * 60_000);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, { board: board.reviewerProcess() });
    const task = await settled(id, "failed");

    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/deadline of 20 minutes/);
    expect((await incompleteEvidence(id))?.cause).toBe("deadline");
  });

  it("ignores attempt records someone else wrote in the task thread", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const forged = (n: number) =>
      [
        "```review-attempt",
        JSON.stringify({
          attemptId: `review-${id}-e1-a${n}`,
          startedAt: "2020-01-01T00:00:00.000Z",
          budgetStartedAt: "2020-01-01T00:00:00.000Z",
        }),
        "```",
      ].join("\n");
    for (const n of [1, 2, 3]) await board.bridge.reply(id, { text: forged(n), noSync: true });

    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis);

    await settled(id, "completed");
    expect(calls).toHaveLength(1);
  });

  it("reads a long task thread to its end, records past its first page included", async () => {
    const { id } = await admitReviewTask(board.bridge);
    for (let n = 0; n < 220; n++) {
      await board.bridge.reply(id, { text: `discussion ${n}`, noSync: true });
    }
    // Three interrupted attempts, all recorded after the first 200 replies.
    for (let n = 0; n < 3; n++) await interruptedProcess(board.reviewerProcess());
    // Without a cursor on any page: reading must not depend on it.
    board.intercept(async ({ method, path, forward }) => {
      if (method !== "GET" || path !== `/messages/${id}`) return undefined;
      const { cursor: _, ...page } = (await (await forward()).json()) as Record<string, unknown>;
      return Response.json(page);
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, { board: board.reviewerProcess() });

    // The spent retries are found on the second page: the task fails without reviewing again.
    const task = await settled(id, "failed");
    expect(calls).toHaveLength(0);
    expect(task?.reason).toMatch(/3 attempts/);
  }, 30_000);
});

describe("failures only the operator can fix", () => {
  it("fails at once on an auth failure with its cause, and claims nothing more until restarted", async () => {
    const first = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ recordSession }) => {
      recordSession("ses_auth");
      throw new ReviewAnalysisError("auth", "model provider rejected the proxy's login (401)");
    });
    const reviewer = start(analysis);

    const task = await settled(first.id, "failed");
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/^auth: model provider rejected the proxy's login/);
    const evidence = await incompleteEvidence(first.id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "auth" });
    expect(evidence.attempts[0].sessions).toEqual(["ses_auth"]);

    const second = await admitReviewTask(board.bridge);
    await reviewer.discover();
    expect(await reviewer.consider(second.id)).toMatchObject({ outcome: "skipped" });
    expect((await taskOf(second.id))?.state).toBe("ready");
    expect(calls).toHaveLength(1);
  });

  it("fails at once on a configuration failure", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      throw new ReviewAnalysisError("config", "Reviewer operator key is empty");
    });
    start(analysis);

    const task = await settled(id, "failed");
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/^config: Reviewer operator key is empty/);
  });
  it("fails only the task whose repository access is refused, and goes on claiming other work", async () => {
    const first = await admitReviewTask(board.bridge);
    let refuse = true;
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (refuse) {
        refuse = false;
        throw new ReviewAnalysisError(
          "access-refused",
          "Repository access refused: GitHub bridge refused repository access (403: acme/web is not an enabled repository)",
        );
      }
      return failingReview;
    });
    const reviewer = start(analysis);

    const task = await settled(first.id, "failed");
    expect(calls).toHaveLength(1);
    expect(task?.reason).toMatch(/^access-refused: .*not an enabled repository/);
    const evidence = await incompleteEvidence(first.id);
    expect(evidence).toMatchObject({ verdict: "INCOMPLETE", cause: "access-refused" });

    const second = await admitReviewTask(board.bridge);
    await reviewer.discover();
    await settled(second.id, "completed");
    expect(calls).toHaveLength(2);
  });
});

describe("questions for a person", () => {
  it("blocks the task with the question and evidence instead of guessing or retrying", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const question =
      "The PR links a private specification the reviewer cannot read: grant access or confirm a general review?";
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ recordSession }) => {
      recordSession("ses_question");
      throw new ReviewAnalysisError("needs-input", question);
    });
    start(analysis);

    const task = await settled(id, "blocked");

    expect(calls).toHaveLength(1);
    expect(task?.blocked).toEqual({ kind: "needs_input", reason: question });
    expect(task?.result).toBeNull();
    const texts = (await reviewerReplies(id)).map((reply) => reply.text).join("\n");
    expect(texts).toContain(question);
    expect(texts).toContain("ses_question");
  });

  it("reviews again with a new execution budget once a person answers and unblocks the task", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (calls.length === 1) throw new ReviewAnalysisError("needs-input", "Which base branch?");
      return failingReview;
    });
    start(analysis, { scanIntervalMs: 100 });
    await settled(id, "blocked");

    await board.bridge.reply(id, { text: "Review against main.", noSync: true });
    await board.bridge.tasks.unblock(id);
    const task = await settled(id, "completed");

    expect(calls).toHaveLength(2);
    expect(parseReviewResult(task?.result ?? "").attemptId).toMatch(/-a1$/);
  });
});

describe("a settlement whose review-settled record never landed", () => {
  /**
   * Once Board took `verb` (block or fail), every reviewer reply is refused, as in an outage,
   * until the worker gives up writing review-settled. Pass `log` to the worker.
   */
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
      /** Resolves once the worker gave up on review-settled; replies work again from then. */
      restored: givenUp.then(() => board.intercept(null)),
    };
  }
  const settledRecords = async (id: string) =>
    (await reviewerReplies(id)).filter((reply) => reply.text.includes("```review-settled"));
  /** The reviewer's `review-attempt` records, oldest first. */
  async function attemptRecords(id: string) {
    return (await reviewerReplies(id))
      .map((reply) => reply.text.match(/```review-attempt\n([\s\S]*?)\n```$/)?.[1])
      .filter((body) => body !== undefined)
      .map((body) => JSON.parse(body as string));
  }
  /** The next fail Board refuses: the process stalls past its lease right before it. */
  function nextFailRefused(id: string) {
    let refused: () => void = () => {};
    const done = new Promise<void>((resolve) => (refused = resolve));
    board.intercept(async ({ method, path, forward }) => {
      if (method !== "POST" || path !== `/tasks/${id}/fail`) return undefined;
      board.intercept(null);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      const response = await forward();
      refused();
      return response;
    });
    return done;
  }
  /** Waits for the task's reviewer replies to include an INCOMPLETE record `count` times. */
  const incompleteRecords = (id: string, count: number) =>
    until(
      async () =>
        (await reviewerReplies(id)).filter((reply) => reply.text.includes("```review-incomplete"))
          .length,
      (found) => found >= count,
    );

  it("reviews with a new budget after a person answers and unblocks, even past the old deadline", {
    timeout: 20_000,
  }, async () => {
    const { id } = await admitReviewTask(board.bridge);
    const answered: boolean[] = [];
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ taskId }) => {
      const { replies } = await board.bridge.thread(taskId, { after: taskId, limit: 200 });
      answered.push(replies.some((reply) => reply.text === "Review against main."));
      if (calls.length === 1) throw new ReviewAnalysisError("needs-input", "Which base branch?");
      return failingReview;
    });
    const outage = repliesDownAfter(id, "block");
    start(analysis, { scanIntervalMs: 100, deadlineMs: 400, log: outage.log });
    await settled(id, "blocked");
    await outage.restored;
    expect(await settledRecords(id)).toHaveLength(0);

    // The person answers after the first budget's deadline.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await board.bridge.reply(id, { text: "Review against main.", noSync: true });
    await board.bridge.tasks.unblock(id);
    const task = await settled(id, "completed");

    expect(answered).toEqual([false, true]);
    expect(parseReviewResult(task?.result ?? "").attemptId).toBe(calls[1]?.input.attemptId);
    expect(calls[1]?.input.attemptId).toMatch(/-e2-a1$/);
    expect((await attemptRecords(id)).at(-1)).toMatchObject({
      previousBudget: { endedBy: "task.unblocked" },
    });
  });

  it("reviews with a new budget after a person reopens the failed task", {
    timeout: 20_000,
  }, async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (calls.length === 1) throw new Error("provider answered 502");
      return failingReview;
    });
    const outage = repliesDownAfter(id, "fail");
    start(analysis, { scanIntervalMs: 100, transientRetries: 0, log: outage.log });
    await settled(id, "failed");
    await outage.restored;
    expect(await settledRecords(id)).toHaveLength(0);

    await board.bridge.tasks.reopen(id);
    const task = await settled(id, "completed");

    expect(calls).toHaveLength(2);
    expect(parseReviewResult(task?.result ?? "").attemptId).toMatch(/-e2-a1$/);
    // The new budget's first attempt says what ended the old one.
    expect(await attemptRecords(id)).toEqual([
      expect.not.objectContaining({ previousBudget: expect.anything() }),
      expect.objectContaining({ previousBudget: { endedBy: "task.reopened" } }),
    ]);
  });

  it("keeps the latest budget when an earlier one was reopened and the latest settlement was refused", {
    timeout: 20_000,
  }, async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      throw new Error("provider answered 502");
    });
    // Budget A: failed, its review-settled lost; a person reopens the task.
    const outage = repliesDownAfter(id, "fail");
    start(analysis, { scanIntervalMs: 100, transientRetries: 0, log: outage.log });
    await settled(id, "failed");
    await outage.restored;
    // Budget B: spent, but Board refuses its fail.
    const failRefused = nextFailRefused(id);
    await board.bridge.tasks.reopen(id);
    await incompleteRecords(id, 2);
    await failRefused;

    // B is still spent: a later claim fails the task without reviewing, counting B alone.
    const task = await until(
      () => taskOf(id),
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
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      throw new Error("provider answered 502");
    });
    const failRefused = nextFailRefused(id);
    const worker = start(analysis, { scanIntervalMs: 3_600_000, transientRetries: 0 });
    await incompleteRecords(id, 1);
    // Do not replace the fault until the pending fail request has reached Board.
    await failRefused;
    // The feed refuses the read from the evidence's position, and only that one, so live events
    // still flow: nothing is reset or settled, and each claim is let go again.
    const evidence = (await reviewerReplies(id))
      .map((reply) => reply.text.match(/```review-incomplete\n([\s\S]*?)\n```$/)?.[1])
      .find((body) => body !== undefined);
    const { feedCursor } = JSON.parse(evidence as string);
    board.intercept(({ method, path, query }) =>
      method === "GET" && path === "/events" && query.get("after") === feedCursor
        ? Response.json(
            { error: { code: "invalid_request", message: "bad read" } },
            { status: 400 },
          )
        : undefined,
    );
    await worker.discover();
    const refused = await until(
      () => taskOf(id),
      (task) => (task?.epoch ?? 0) >= 2 && task?.state === "ready",
    );
    expect(calls).toHaveLength(1);
    // Left alone until the next discovery: a direct reference does not claim it again at once.
    expect(await worker.consider(id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/unreadable/),
    });
    expect((await taskOf(id))?.epoch).toBe(refused?.epoch);

    // Once the feed answers, at the next discovery, the spent budget stands.
    board.intercept(null);
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await worker.discover();
    await settled(id, "failed");
    expect(calls).toHaveLength(1);
  });

  it("ends the budget at evidence older than the feed keeps, as Board's expired cursor says", {
    timeout: 20_000,
  }, async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (calls.length === 1) throw new Error("provider answered 502");
      return failingReview;
    });
    const failRefused = nextFailRefused(id);
    start(analysis, { scanIntervalMs: 100, transientRetries: 0 });
    await incompleteRecords(id, 1);
    // Do not replace the fault until the pending fail request has reached Board.
    await failRefused;
    board.intercept(({ method, path }) =>
      method === "GET" && path === "/events"
        ? Response.json(
            { error: { code: "cursor_expired", message: "this cursor is past retention" } },
            { status: 410 },
          )
        : undefined,
    );

    await settled(id, "completed");
    expect(calls).toHaveLength(2);
    expect((await attemptRecords(id)).at(-1)).toMatchObject({
      previousBudget: { endedBy: "cursor_expired" },
    });
  });
});
