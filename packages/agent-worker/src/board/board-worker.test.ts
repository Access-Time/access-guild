import { createHash } from "node:crypto";
import { parseWalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordingAnalysis } from "../../testing/explain-task.ts";
import { type FakeWorkers, startFakeWorkers } from "../../testing/fake-worker.ts";
import { aborted, until } from "../../testing/worker-harness.ts";
import { AttemptError } from "./attempt.ts";
import { BoardRefusal } from "./board-client.ts";

let workers: FakeWorkers;

beforeEach(() => {
  workers = startFakeWorkers();
});

afterEach(async () => {
  vi.useRealTimers();
  await workers.close();
});

const stateOf = (taskId: string) => workers.fake.task(taskId).state;

describe("a Board worker on the hub", () => {
  it("claims a ready task it hears of, runs one attempt, uploads the report and completes the task with it", async () => {
    const { analysis, calls } = recordingAnalysis();
    workers.start(analysis);
    const id = workers.fake.admit("explain");

    await until(
      () => stateOf(id),
      (state) => state === "completed",
    );

    const task = workers.fake.task(id);
    expect(calls.map((input) => [input.taskId, input.epoch, input.attemptId])).toEqual([
      [id, 1, `explain-${id}-e1-a1`],
    ]);
    expect(calls[0]?.request).toEqual(task.request);
    const stored = workers.fake.report(task.result?.report ?? "");
    expect(
      createHash("sha256")
        .update(stored ?? "")
        .digest("hex"),
    ).toBe(task.result?.sha256);
    const report = parseWalkthroughReport(JSON.parse(new TextDecoder().decode(stored)));
    expect(report.binding).toMatchObject({ taskId: id, attemptId: `explain-${id}-e1-a1` });
    expect(task.events.map((event) => event.type)).toEqual([
      "created",
      "claimed",
      "attempt-started",
      "attempt-ended",
      "completed",
    ]);
    expect(task.events[3]?.data).toEqual({
      attemptId: `explain-${id}-e1-a1`,
      outcome: "completed",
      sessions: ["ses_1"],
    });
  });

  it("waits for work it is told of, and claims only its own role's kind", async () => {
    const { analysis, calls } = recordingAnalysis();
    workers.start(analysis);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const review = workers.fake.admit("review");
    const explain = workers.fake.admit("explain");

    await until(
      () => stateOf(explain),
      (state) => state === "completed",
    );
    expect(stateOf(review)).toBe("ready");
    expect(workers.fake.task(review).epoch).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("works one task at a time: work admitted while it is busy waits until the current task settles", async () => {
    let finish: () => void = () => {};
    const busy = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { analysis, calls } = recordingAnalysis(async (input) => {
      if (calls.length === 1) await busy;
      return { text: `explained ${input.taskId}` };
    });
    workers.start(analysis);
    const first = workers.fake.admit("explain");
    await until(
      () => calls.length,
      (count) => count === 1,
    );
    const second = workers.fake.admit("explain");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stateOf(second)).toBe("ready");

    finish();
    await until(
      () => [stateOf(first), stateOf(second)],
      (states) => states.every((state) => state === "completed"),
    );
  });
});

const typesOf = (taskId: string) => workers.fake.events(taskId).map((event) => event.type);
const ended = (taskId: string) =>
  workers.fake
    .events(taskId)
    .filter((event) => event.type === "attempt-ended")
    .map((event) => event.data);

describe("attempts in one claim", () => {
  it("retries a transient failure in a fresh attempt of the same claim, and completes", async () => {
    const { analysis, calls } = recordingAnalysis(async (input) => {
      input.recordSession(`ses_${calls.length}`);
      if (calls.length === 1) throw new Error("compiler crashed");
      return { text: "explained", sessions: [`ses_${calls.length}`] };
    });
    const worker = workers.start(analysis, { findWork: false });
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toMatchObject({
      outcome: "completed",
      attemptId: `explain-${id}-e1-a2`,
    });
    expect(calls.map((input) => input.attemptId)).toEqual([
      `explain-${id}-e1-a1`,
      `explain-${id}-e1-a2`,
    ]);
    expect(ended(id)).toEqual([
      {
        attemptId: `explain-${id}-e1-a1`,
        outcome: "transient",
        cause: "explain analysis could not finish: compiler crashed",
        sessions: ["ses_1"],
      },
      { attemptId: `explain-${id}-e1-a2`, outcome: "completed", sessions: ["ses_2"] },
    ]);
    expect(workers.fake.task(id).budget.counted).toBe(2);
  });

  it("ends an attempt whose output the contract refuses as transient, and stops when the hub says the budget is spent", async () => {
    const run = vi.fn(async () => ({ text: "" }));
    const worker = workers.start(run, { findWork: false });
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toEqual({
      outcome: "failed",
      reason: "execution budget spent: no attempt left",
    });
    expect(run).toHaveBeenCalledTimes(3);
    expect(ended(id).map((data) => data?.outcome)).toEqual(["transient", "transient", "transient"]);
    expect(ended(id)[0]?.cause).toMatch(/^explain analysis produced an invalid walkthrough: /);
    expect(workers.fake.task(id)).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: no attempt left" },
    });
  });

  it("continues the attempt count of earlier claims: the hub's budget holds across claims", async () => {
    const id = workers.fake.admit("explain");
    const otherKey = workers.fake.machineKey("other-machine", "explainer");
    const elsewhere = workers.fake.client(otherKey);
    const claim = await elsewhere.claim({ taskId: id, leaseMs: 300_000, deadlineMs: 600_000 });
    if (claim.status !== "claimed") throw new Error("not claimed");
    const first = await elsewhere.startAttempt({ taskId: id, epoch: claim.epoch });
    await elsewhere.endAttempt({
      taskId: id,
      epoch: claim.epoch,
      attemptId: first.attemptId,
      outcome: "transient",
      cause: "boom",
      sessions: [],
    });
    await elsewhere.release({ taskId: id, epoch: claim.epoch, cause: "transient", reason: "boom" });

    const { analysis, calls } = recordingAnalysis();
    const worker = workers.start(analysis, { findWork: false });
    expect(await worker.consider(id)).toMatchObject({ outcome: "completed" });
    expect(calls.map((input) => input.attemptId)).toEqual([`explain-${id}-e2-a2`]);
    expect(workers.fake.task(id).budget.counted).toBe(2);
  });

  it("fails a task whose request is not a valid request, without an attempt", async () => {
    const id = workers.fake.admit("explain");
    Object.assign(workers.fake.task(id).request, { schema: "unknown" });
    const run = vi.fn(async () => ({ text: "x" }));
    const worker = workers.start(run, { findWork: false });

    const outcome = await worker.consider(id);
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(outcome.outcome === "failed" && outcome.reason).toMatch(/^explain request is invalid: /);
    expect(run).not.toHaveBeenCalled();
    expect(stateOf(id)).toBe("failed");
  });
});

describe("losing the claim", () => {
  it("aborts the attempt when the hub answers claim-lost to a renewal, and accepts nothing", async () => {
    const id = workers.fake.admit("explain");
    let signal: AbortSignal | undefined;
    const worker = workers.start(
      async (input) => {
        signal = input.signal;
        workers.fake.cancel(id);
        await aborted(input.signal);
        return { text: "too late" };
      },
      { findWork: false, renewIntervalMs: 10 },
    );

    const outcome = await worker.consider(id);
    expect(outcome).toEqual({
      outcome: "claim-lost",
      attemptId: `explain-${id}-e1-a1`,
      reason: "claim lost: the task was canceled",
    });
    expect(signal?.aborted).toBe(true);
    expect(workers.fake.calls("uploadReport")).toEqual([]);
    expect(stateOf(id)).toBe("canceled");
  });

  it("gives racing workers one owner: one attempt runs, one report is accepted", async () => {
    const id = workers.fake.admit("explain");
    const { analysis, calls } = recordingAnalysis();
    const rival = workers.fake.client(workers.fake.machineKey("rival", "explainer"));
    const first = workers.start(analysis, { findWork: false });
    const second = workers.start(analysis, { findWork: false, board: rival });

    const outcomes = await Promise.all([first.consider(id), second.consider(id)]);
    expect(outcomes.map((outcome) => outcome.outcome).sort()).toEqual(["completed", "skipped"]);
    expect(calls).toHaveLength(1);
    expect(workers.fake.task(id).epoch).toBe(1);
  });

  it("stops the attempt when renewals keep failing until the lease runs out, and accepts nothing", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-01T10:00:00.000Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    workers.fake.fault("renew", "unreachable", 100);
    let signal: AbortSignal | undefined;
    const worker = workers.start(
      async (input) => {
        signal = input.signal;
        await aborted(input.signal);
        return { text: "too late" };
      },
      { findWork: false, leaseMs: 60_000 },
    );
    const id = workers.fake.admit("explain");
    const outcome = worker.consider(id);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await outcome).toMatchObject({
      outcome: "claim-lost",
      reason: "claim lost: the lease ran out while renewal failed",
    });
    expect(workers.fake.task(id)).toMatchObject({ state: "ready", budget: { counted: 1 } });
    expect(workers.fake.calls("uploadReport")).toEqual([]);
  });

  it("skips a task another machine claimed first", async () => {
    const id = workers.fake.admit("explain");
    const rival = workers.fake.client(workers.fake.machineKey("rival", "explainer"));
    await rival.claim({ taskId: id, leaseMs: 300_000, deadlineMs: 600_000 });
    const run = vi.fn(async () => ({ text: "x" }));

    expect(await workers.start(run, { findWork: false }).consider(id)).toEqual({
      outcome: "skipped",
      reason: "already-claimed",
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("stopping and draining", () => {
  it("releases the held task as paused when it stops, so the attempt does not count", async () => {
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const worker = workers.start(async (input) => {
      input.recordSession("ses_paused");
      started();
      await aborted(input.signal);
      throw new Error("aborted");
    });
    const id = workers.fake.admit("explain");
    await running;

    await worker.stop();

    const task = workers.fake.task(id);
    expect(task.state).toBe("ready");
    expect(task.budget.counted).toBe(0);
    expect(ended(id)).toEqual([
      {
        attemptId: `explain-${id}-e1-a1`,
        outcome: "released",
        cause: "the worker stopped",
        sessions: ["ses_paused"],
      },
    ]);
    expect(typesOf(id).at(-1)).toBe("released");
    expect(task.events.at(-1)?.data).toEqual({ cause: "paused", reason: "the worker stopped" });
  });

  it("drains: finishes the task in hand, then claims nothing more", async () => {
    let finish: () => void = () => {};
    const finishing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { analysis, calls } = recordingAnalysis(async () => {
      await finishing;
      return { text: "explained" };
    });
    const worker = workers.start(analysis);
    const first = workers.fake.admit("explain");
    await until(
      () => calls.length,
      (count) => count === 1,
    );
    const draining = worker.drain();
    const second = workers.fake.admit("explain");
    finish();
    await draining;

    expect(stateOf(first)).toBe("completed");
    expect(stateOf(second)).toBe("ready");
    expect(calls).toHaveLength(1);
  });
});

describe("the lease and the deadline", () => {
  it("renews the lease every third of the lease while the attempt runs", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-01T10:00:00.000Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    let finish: () => void = () => {};
    const finishing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const worker = workers.start(
      async () => {
        await finishing;
        return { text: "explained" };
      },
      { findWork: false, leaseMs: 60_000 },
    );
    const id = workers.fake.admit("explain");
    const outcome = worker.consider(id);
    await vi.advanceTimersByTimeAsync(0);
    const claimedAt = Date.now();
    expect(workers.fake.task(id).claim?.until).toBe(claimedAt + 60_000);

    await vi.advanceTimersByTimeAsync(19_000);
    expect(workers.fake.calls("renew")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(workers.fake.calls("renew")).toHaveLength(1);
    expect(workers.fake.task(id).claim?.until).toBe(claimedAt + 80_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(workers.fake.calls("renew")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(workers.fake.task(id).state).toBe("claimed");

    finish();
    expect(await outcome).toMatchObject({ outcome: "completed" });
  });

  it("stops the attempt at the deadline the hub's budget gives, and the hub fails the task there", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-01T10:00:00.000Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    let signal: AbortSignal | undefined;
    const worker = workers.start(
      async (input) => {
        signal = input.signal;
        await aborted(input.signal);
        throw new Error("aborted");
      },
      { findWork: false, deadlineMs: 2 * 60_000, leaseMs: 60_000 },
    );
    const id = workers.fake.admit("explain");
    const outcome = worker.consider(id);

    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual({
      outcome: "failed",
      reason: "explain deadline passed; the hub fails the task at its deadline",
    });
    expect(signal?.aborted).toBe(true);
    expect(workers.fake.task(id)).toMatchObject({
      state: "failed",
      failure: { reason: "execution budget spent: the deadline passed" },
    });
  });

  it("keeps the deadline the first claim fixed, with the time the task waited released left out", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-12-01T10:00:00.000Z"),
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    const id = workers.fake.admit("explain");
    const first = workers.fake.client(workers.fake.machineKey("first", "explainer"));
    const claim = await first.claim({ taskId: id, leaseMs: 60_000, deadlineMs: 5 * 60_000 });
    if (claim.status !== "claimed") throw new Error("not claimed");
    await vi.advanceTimersByTimeAsync(30_000);
    await first.release({ taskId: id, epoch: claim.epoch, cause: "paused", reason: "pause --now" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    let signal: AbortSignal | undefined;
    const worker = workers.start(
      async (input) => {
        signal = input.signal;
        await aborted(input.signal);
        throw new Error("aborted");
      },
      { findWork: false, deadlineMs: 20 * 60_000 },
    );
    const outcome = worker.consider(id);
    await vi.advanceTimersByTimeAsync(4.5 * 60_000 - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ outcome: "failed" });
    expect(workers.fake.task(id).failure?.reason).toBe(
      "execution budget spent: the deadline passed",
    );
  });
});

describe("completion", () => {
  it("repeats complete after a dropped answer, and the hub answers the repeat as success", async () => {
    workers.fake.fault("complete", "drop-answer");
    const worker = workers.start(recordingAnalysis().analysis, {
      findWork: false,
      completeRetryMs: 1,
    });
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toMatchObject({ outcome: "completed" });
    expect(workers.fake.calls("complete")).toHaveLength(2);
    expect(typesOf(id).filter((type) => type === "completed")).toHaveLength(1);
    expect(workers.logs.join("\n")).toMatch(
      /completion got no answer \(connection lost during complete\)/,
    );
  });

  it("repeats complete when the hub was not reached, and completes", async () => {
    workers.fake.fault("complete", "unreachable", 2);
    const worker = workers.start(recordingAnalysis().analysis, {
      findWork: false,
      completeRetryMs: 1,
    });
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toMatchObject({ outcome: "completed" });
    expect(workers.fake.calls("complete")).toHaveLength(3);
    expect(stateOf(id)).toBe("completed");
  });

  it("ends the attempt as transient when the hub refuses the report, and tries a fresh attempt", async () => {
    const board = workers.board;
    let refused = false;
    const complete = board.complete.bind(board);
    board.complete = async (input) => {
      if (!refused) {
        refused = true;
        throw new BoardRefusal("report-refused", "the sha256 does not match the stored file");
      }
      return complete(input);
    };
    const worker = workers.start(recordingAnalysis().analysis, { findWork: false });
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toMatchObject({
      outcome: "completed",
      attemptId: `explain-${id}-e1-a2`,
    });
    expect(ended(id)[0]).toMatchObject({
      outcome: "transient",
      cause: "the hub refused the walkthrough: the sha256 does not match the stored file",
    });
  });
});

describe("what the worker does for each refusal", () => {
  it("halts with the reason, claiming nothing, when the hub refuses its machine key", async () => {
    const reasons: string[] = [];
    workers.fake.revoke(workers.machineKey);
    const id = workers.fake.admit("explain");
    const run = vi.fn(async () => ({ text: "x" }));
    workers.start(run, { onHalt: (reason) => reasons.push(reason) });

    await until(
      () => reasons,
      (list) => list.length > 0,
    );
    expect(reasons[0]).toMatch(
      /^config failure: the hub refused this machine's explainer machine key \(key-refused: machine key revoked\)\. Store a new machine key with `pnpm factory machine-key explainer`/,
    );
    expect(run).not.toHaveBeenCalled();
    expect(stateOf(id)).toBe("ready");
  });

  it("halts when its key is revoked during an attempt, stopping the attempt", async () => {
    const reasons: string[] = [];
    const id = workers.fake.admit("explain");
    const worker = workers.start(
      async (input) => {
        workers.fake.revoke(workers.machineKey);
        await aborted(input.signal);
        throw new Error("aborted");
      },
      { findWork: false, renewIntervalMs: 10, onHalt: (reason) => reasons.push(reason) },
    );

    expect(await worker.consider(id)).toMatchObject({ outcome: "halted" });
    expect(reasons[0]).toMatch(/key-refused: machine key revoked/);
    expect(workers.fake.task(id)).toMatchObject({ state: "ready", budget: { counted: 0 } });
  });

  it("halts when its key's role does not fit the task's kind", async () => {
    const reasons: string[] = [];
    const id = workers.fake.admit("review");
    const worker = workers.start(async () => ({ text: "x" }), {
      findWork: false,
      onHalt: (reason) => reasons.push(reason),
    });

    expect(await worker.consider(id)).toMatchObject({ outcome: "halted" });
    expect(reasons[0]).toMatch(/role-refused: the explainer role does not work review tasks/);
    expect(stateOf(id)).toBe("ready");
  });

  it("halts naming the setting when the hub is misconfigured", async () => {
    const reasons: string[] = [];
    workers.board.startAttempt = async () => {
      throw new BoardRefusal("hub-misconfigured", "GITHUB_APP_ID is not set");
    };
    const worker = workers.start(async () => ({ text: "x" }), {
      findWork: false,
      onHalt: (reason) => reasons.push(reason),
    });

    expect(await worker.consider(workers.fake.admit("explain"))).toMatchObject({
      outcome: "halted",
    });
    expect(reasons[0]).toMatch(
      /^config failure: the hub is misconfigured: GITHUB_APP_ID is not set\. Fix it \(ask the hub operator/,
    );
  });

  it("fails just the task when repository access is refused, and goes on working", async () => {
    const reasons: string[] = [];
    let attempts = 0;
    const worker = workers.start(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new AttemptError("access-refused", "Repository access refused: repository-refused");
        }
        return { text: "explained" };
      },
      { findWork: false, onHalt: (reason) => reasons.push(reason) },
    );
    const refused = workers.fake.admit("explain");
    const next = workers.fake.admit("explain");

    expect(await worker.consider(refused)).toEqual({
      outcome: "failed",
      reason: "access-refused: Repository access refused: repository-refused",
    });
    expect(workers.fake.task(refused).failure).toEqual({
      reason: "access-refused: Repository access refused: repository-refused",
    });
    expect(ended(refused)[0]).toMatchObject({ outcome: "failed" });
    expect(await worker.consider(next)).toMatchObject({ outcome: "completed" });
    expect(reasons).toEqual([]);
  });

  it("fails the task and halts on an auth failure: later tasks stay ready", async () => {
    const reasons: string[] = [];
    const id = workers.fake.admit("explain");
    workers.start(
      async () => {
        throw new AttemptError("auth", "The model API rejected the client key.");
      },
      { onHalt: (reason) => reasons.push(reason) },
    );
    await until(
      () => reasons,
      (list) => list.length > 0,
    );
    const later = workers.fake.admit("explain");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(workers.fake.task(id).failure?.reason).toBe(
      "auth: The model API rejected the client key.",
    );
    expect(reasons[0]).toMatch(/^auth failure: The model API rejected the client key\./);
    expect(stateOf(later)).toBe("ready");
  });

  it("ends the attempt as transient when GitHub does not answer the hub", async () => {
    let attempts = 0;
    const worker = workers.start(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new BoardRefusal("github-unavailable", "GitHub did not answer");
        return { text: "explained" };
      },
      { findWork: false },
    );
    const id = workers.fake.admit("explain");

    expect(await worker.consider(id)).toMatchObject({ outcome: "completed" });
    expect(ended(id)[0]).toMatchObject({
      outcome: "transient",
      cause: "explain analysis could not finish: github-unavailable: GitHub did not answer",
    });
  });

  it("acts on a refusal the attempt itself met, as for a refusal of its own Board calls", async () => {
    const reasons: string[] = [];
    const refusals = [
      new BoardRefusal("claim-lost", "the lease ran out"),
      new BoardRefusal("repository-refused", "the installation cannot read acme/web"),
      new BoardRefusal("budget-spent", "execution budget spent: the deadline passed"),
      new BoardRefusal("hub-misconfigured", "GITHUB_APP_PRIVATE_KEY is not set"),
    ];
    const worker = workers.start(
      async () => {
        throw refusals.shift();
      },
      { findWork: false, onHalt: (reason) => reasons.push(reason) },
    );
    const ids = refusals.map(() => workers.fake.admit("explain"));

    const outcomes = [];
    for (const id of ids) outcomes.push(await worker.consider(id));

    expect(outcomes.map((outcome) => outcome.outcome)).toEqual([
      "claim-lost",
      "failed",
      "failed",
      "halted",
    ]);
    expect(workers.fake.task(ids[1] ?? "").failure).toEqual({
      reason: "access-refused: repository-refused: the installation cannot read acme/web",
    });
    expect(reasons).toEqual([
      expect.stringMatching(/^config failure: the hub is misconfigured: GITHUB_APP_PRIVATE_KEY/),
    ]);
  });
});
