import { createHash } from "node:crypto";
import { ModelCheckRefused } from "@access-guild/agent-runtime/model-endpoint";
import { formatReviewTaskText } from "@access-guild/contracts";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import type { RepositoryRemote } from "@access-guild/repository-snapshot/workspace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewerCredential } from "./board-access.ts";
import { bridgeRepositorySource } from "./review-repository.ts";
import {
  ModelCallFailed,
  type ReviewAnalysis,
  type ReviewAnalysisResult,
  type ReviewWorker,
  type ReviewWorkerOptions,
  startReviewWorker,
} from "./review-worker.ts";
import {
  admitReviewTask,
  type LocalBoard,
  REVIEWER_PRINCIPAL,
  reviewRequest,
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
    trustedProducer: board.trustedProducer,
    analysis,
    log: process.env.DEBUG_WORKER ? (line) => console.log(line) : () => {},
    retryDelayMs: 0,
    ...options,
  });
  workers.push(worker);
  return worker;
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;
const settled = (id: string, state: string) =>
  until(
    () => taskOf(id),
    (task) => task?.state === state,
  );

describe("reviewer working trusted review tasks from Board", () => {
  it("claims a trusted review task, accepts a validated report on it and completes it", async () => {
    const { id, request } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "completed",
    );

    // Reasoning started only once the reviewer held the claim.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.taskAtStart.task?.state).toBe("claimed");
    expect(calls[0]?.taskAtStart.task?.claim?.actor).toBe(REVIEWER_ACTOR);
    expect(calls[0]?.input.request).toEqual(request);

    // The completion names the accepted report: a reply by the reviewer carrying it.
    const result = parseReviewResult(task?.result ?? "");
    expect(result.verdict).toBe("FAIL");
    const { replies } = await board.bridge.thread(id);
    const reply = replies.find((message) => message.id === result.report.message);
    expect(reply?.by.actor).toBe(REVIEWER_ACTOR);
    expect(reply?.attachments.map((file) => file.id)).toContain(result.report.attachment);
    expect(reply?.text).toContain("FAIL");

    const bytes = new Uint8Array(
      await (await board.bridge.download(result.report.attachment)).arrayBuffer(),
    );
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.report.sha256);
    const report: ReviewReport = parseReviewReport(JSON.parse(new TextDecoder().decode(bytes)));
    expect(report.binding).toEqual({
      taskId: id,
      attemptId: result.attemptId,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
      },
    });
    expect(report.binding.attemptId).toBe(calls[0]?.input.attemptId);
    expect(report.findings).toEqual(failingReview.findings);
    expect(report.sessions).toEqual(["ses_review_1"]);

    // All of it went through the Board gateway's allowlist, none of it refused.
    const routes = new Set(board.gateway.logs.map((entry) => `${entry.route} ${entry.outcome}`));
    for (const route of [
      "POST /tasks/claim",
      "POST /tasks/:id/<claim write>",
      "POST /messages",
      "POST /attachments",
      "GET /messages/:id",
    ]) {
      expect(routes).toContain(`${route} forwarded`);
    }
    expect(board.gateway.logs.filter((entry) => entry.outcome !== "forwarded")).toEqual([]);
  });
});

describe("review attempts on Board", () => {
  it("records the attempt on the task before reasoning, without credentials", async () => {
    const { id, request } = await admitReviewTask(board.bridge);
    const seen: string[] = [];
    const { analysis } = recordingAnalysis(board.bridge, async ({ taskId }) => {
      seen.push(...(await board.bridge.thread(taskId)).replies.map((reply) => reply.text));
      return failingReview;
    });
    start(analysis);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "completed",
    );
    const { attemptId } = parseReviewResult(task?.result ?? "");
    const attempt = seen.find((text) => text.includes(attemptId));
    expect(attempt).toContain(request.requestId);
    expect(attempt).toContain(request.pullRequest.head.sha);
    expect(attempt).toContain(`${request.repository.fullName}#${request.pullRequest.number}`);

    const { replies, message } = await board.bridge.thread(id);
    const written = [message.task?.result ?? "", ...replies.map((reply) => reply.text)];
    for (const reply of replies) {
      for (const file of reply.attachments) {
        written.push(await (await board.bridge.download(file.id)).text());
      }
    }
    expect(written.join("\n")).not.toContain(board.reviewerToken);
  });

  it("completes a review whose code verdict is FAIL, and one with no optional spec", async () => {
    const general: ReviewAnalysisResult = {
      ...failingReview,
      verdict: "PASS",
      findings: [],
      coverage: { standards: "performed", spec: "unavailable" },
    };
    const first = await admitReviewTask(board.bridge);
    const second = await admitReviewTask(board.bridge);
    const results = [failingReview, general];
    const { analysis } = recordingAnalysis(board.bridge, async () => results.shift() ?? general);
    start(analysis);

    for (const { id } of [first, second]) {
      const task = await until(
        () => taskOf(id),
        (state) => state?.state === "completed",
      );
      expect(task?.state).toBe("completed");
    }
  });

  it("fails the task, accepting no report, when analysis cannot finish", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis } = recordingAnalysis(board.bridge, async () => {
      throw new Error("model call failed: provider unavailable");
    });
    start(analysis);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "failed",
    );
    expect(task?.reason).toMatch(/provider unavailable/);
    expect(task?.result).toBeNull();
  });

  it("fails the task when analysis returns a report the contract rejects", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis } = recordingAnalysis(board.bridge, async () => ({
      ...failingReview,
      findings: [],
    }));
    start(analysis);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "failed",
    );
    expect(task?.reason).toMatch(/invalid report/);
    const { replies } = await board.bridge.thread(id);
    expect(replies.some((reply) => reply.attachments.length > 0)).toBe(false);
  });

  it("works one task at a time; later work stays ready until the current one settles", async () => {
    const first = await admitReviewTask(board.bridge);
    const second = await admitReviewTask(board.bridge);
    let finish: () => void = () => {};
    const { analysis, calls } = recordingAnalysis(board.bridge, async () => {
      if (calls.length === 1) await new Promise<void>((resolve) => (finish = resolve));
      return failingReview;
    });
    start(analysis);

    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await taskOf(second.id))?.state).toBe("ready");
    expect(calls).toHaveLength(1);

    finish();
    for (const { id } of [first, second]) {
      await until(
        () => taskOf(id),
        (state) => state?.state === "completed",
      );
    }
  });

  it("waits idle without reasoning and wakes on new work through claim-and-wait alone", async () => {
    // No event stream and no listing of ready tasks: only claim-and-wait can find the work.
    board.intercept(({ method, path, query }) =>
      (method === "GET" &&
        path === "/events" &&
        (Number(query.get("wait") ?? 0) > 0 || query.has("label"))) ||
      (method === "GET" && path === "/tasks")
        ? new Response("not how the reviewer finds work", { status: 503 })
        : undefined,
    );
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls).toHaveLength(0);

    const { id } = await admitReviewTask(board.bridge);
    await until(
      () => taskOf(id),
      (state) => state?.state === "completed",
    );
    expect(calls).toHaveLength(1);
  });

  it("releases a held task when the worker stops, so it can be claimed again", async () => {
    const { id } = await admitReviewTask(board.bridge);
    let aborted = false;
    const { analysis, calls } = recordingAnalysis(
      board.bridge,
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          });
        }),
    );
    const reviewer = start(analysis);
    await until(
      async () => calls.length,
      (count) => count === 1,
    );

    await reviewer.stop();

    expect(aborted).toBe(true);
    const task = await taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.result).toBeNull();
  });
});

describe("losing the claim", () => {
  const reviewerReplies = async (id: string) =>
    (await board.bridge.thread(id)).replies.filter((reply) => reply.by.actor === REVIEWER_ACTOR);

  it("stops analysis when renewal finds the claim lost, and accepts nothing", async () => {
    const { id } = await admitReviewTask(board.bridge);
    let aborted: unknown;
    const { analysis, calls } = recordingAnalysis(
      board.bridge,
      ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = signal.reason;
            // A model that keeps going regardless: its output must still not be accepted.
            resolve(failingReview);
          });
        }),
    );
    const reviewer = start(analysis, { renewIntervalMs: 50 });

    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    // The bridge supersedes the task while the review runs.
    await board.bridge.tasks.cancel(id, "superseded by head ffff");

    await until(
      async () => aborted,
      (reason) => reason !== undefined,
    );
    expect(String(aborted)).toMatch(/claim/);
    await reviewer.idle();
    expect((await taskOf(id))?.state).toBe("canceled");
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
  });

  it("stops the attempt when renewals keep failing until the lease runs out, accepting nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ signal }) => {
      await aborted(signal);
      // A model that keeps going regardless: its output must still not be accepted.
      return failingReview;
    });
    start(analysis, { renewIntervalMs: 50 });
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

    vi.setSystemTime(Date.now() + 6 * 60_000);
    const reason = await aborted(calls[0]?.input.signal as AbortSignal);
    board.intercept(null);
    // Once its attempt stopped, the process may claim the task again only as a new attempt.
    await until(
      async () => calls.length,
      (count) => count === 2,
    );

    expect(String(reason)).toMatch(/lease/);
    expect(calls[1]?.input.attemptId).not.toBe(calls[0]?.input.attemptId);
    const task = await taskOf(id);
    expect(task?.result).toBeNull();
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
  });

  it("leaves a report stored just before a takeover unaccepted by its stale owner; only a later valid owner accepts it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    const stale = recordingAnalysis(board.bridge);
    const other = board.reviewerProcess();
    let takenOver: number | undefined;
    board.intercept(async ({ path }) => {
      if (!path.endsWith(`/tasks/${id}/complete`)) return undefined;
      // Between storing its report and completing, the process stalls past its lease.
      board.intercept(null);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      takenOver = (await other.tasks.claim(id, { lease: 300 })).epoch;
      return undefined;
    });
    const staleWorker = start(stale.analysis, { findWork: false });
    const outcome = await staleWorker.consider(id);

    expect(outcome.outcome).toBe("claim-lost");
    expect(takenOver).toBe(2);
    const storedByStale = (await reviewerReplies(id)).filter((r) => r.attachments.length > 0);
    expect(storedByStale).toHaveLength(1);
    expect((await taskOf(id))?.result).toBeNull();

    // Both processes end; the new owner's lease runs out. A later owner validates the report,
    // stored while its owner's lease still ran, and accepts it under its own claim.
    await staleWorker.stop();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    const later = recordingAnalysis(board.bridge);
    start(later.analysis, { board: board.reviewerProcess() });
    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "completed",
    );
    const result = parseReviewResult(task?.result ?? "");
    expect(task?.epoch).toBe(3);
    expect(result.attemptId).toBe(stale.calls[0]?.input.attemptId);
    expect(result.report.message).toBe(storedByStale[0]?.id);
    expect(later.calls).toHaveLength(0);
  });

  it("stores no report once the worker stops between renewing and storing", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis } = recordingAnalysis(board.bridge);
    let stopping: Promise<void> | undefined;
    board.intercept(async ({ method, path }) => {
      if (method !== "POST" || path !== "/attachments") return undefined;
      board.intercept(null);
      // Shutdown releases the claim while the report upload is in flight.
      stopping = reviewer.stop();
      await settled(id, "ready");
      return undefined;
    });
    const reviewer = start(analysis, { findWork: false });
    const outcome = await reviewer.consider(id);
    await stopping;

    expect(outcome.outcome).toBe("claim-lost");
    expect((await taskOf(id))?.state).toBe("ready");
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
  });

  it("never accepts a report that landed after its claim was released, even before the lease ran out", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const stale = recordingAnalysis(board.bridge);
    let uploaded = false;
    board.intercept(async ({ method, path }) => {
      if (method === "POST" && path === "/attachments") uploaded = true;
      if (!uploaded || method !== "POST" || path !== "/messages") return undefined;
      board.intercept(null);
      // The report's reply is on its way when shutdown releases the claim; it lands right after.
      void staleWorker.stop();
      await settled(id, "ready");
      return undefined;
    });
    const staleWorker = start(stale.analysis, { findWork: false });
    expect((await staleWorker.consider(id)).outcome).toBe("claim-lost");
    await staleWorker.stop();
    const [late] = (await reviewerReplies(id)).filter((reply) => reply.attachments.length > 0);
    expect(late).toBeDefined();

    // Within the stale claim's lease: only the end of that claim says the report is stale.
    const recovered = recordingAnalysis(board.bridge);
    start(recovered.analysis, { board: board.reviewerProcess() });
    const task = await settled(id, "completed");

    expect(recovered.calls).toHaveLength(1);
    const result = parseReviewResult(task?.result ?? "");
    expect(result.attemptId).toBe(recovered.calls[0]?.input.attemptId);
    expect(result.report.message).not.toBe(late?.id);
  });

  it("gives racing reviewer processes one owner: one attempt reasons, one report is accepted", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const racers = [board.reviewer, board.reviewerProcess(), board.reviewerProcess()].map(
      (handle) => start(analysis, { board: handle, findWork: false }),
    );
    const outcomes = await Promise.all(racers.map((racer) => racer.consider(id)));

    expect(outcomes.filter((outcome) => outcome.outcome === "completed")).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const task = await taskOf(id);
    expect(task?.state).toBe("completed");
    const result = parseReviewResult(task?.result ?? "");
    expect(result.attemptId).toBe(calls[0]?.input.attemptId);
    const stored = (await reviewerReplies(id)).filter((reply) => reply.attachments.length > 0);
    expect(stored.map((reply) => reply.id)).toEqual([result.report.message]);
  });

  it("lets another process take over once the lease ran out; the stale one cannot accept or overwrite", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    let finishStale: () => void = () => {};
    const stale = recordingAnalysis(board.bridge, async () => {
      // A stalled process: no renewal runs, and its model output only arrives after takeover.
      await new Promise<void>((resolve) => (finishStale = resolve));
      return failingReview;
    });
    const staleWorker = start(stale.analysis, { renewIntervalMs: 3_600_000 });
    await until(
      async () => stale.calls.length,
      (count) => count === 1,
    );

    vi.setSystemTime(Date.now() + 6 * 60_000);
    const passing: ReviewAnalysisResult = { ...failingReview, verdict: "PASS", findings: [] };
    const taker = recordingAnalysis(board.bridge, async () => passing);
    start(taker.analysis, { board: board.reviewerProcess() });
    const completed = await until(
      () => taskOf(id),
      (state) => state?.state === "completed",
    );
    finishStale();
    await staleWorker.idle();

    const after = await taskOf(id);
    expect(after?.state).toBe("completed");
    expect(after?.result).toBe(completed?.result);
    const result = parseReviewResult(after?.result ?? "");
    expect(result.attemptId).toBe(taker.calls[0]?.input.attemptId);
    expect(result.attemptId).not.toBe(stale.calls[0]?.input.attemptId);
    expect(result.verdict).toBe("PASS");
    const stored = (await reviewerReplies(id)).filter((reply) => reply.attachments.length > 0);
    expect(stored.map((reply) => reply.id)).toEqual([result.report.message]);
    expect(stale.calls[0]?.input.signal.aborted).toBe(true);
  });

  it("does not accept a report finished after the claim was lost", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge, async ({ taskId }) => {
      await board.bridge.tasks.cancel(taskId, "superseded by head ffff");
      return failingReview;
    });
    const reviewer = start(analysis);

    await until(
      async () => calls.length,
      (count) => count === 1,
    );
    await reviewer.idle();

    const task = await taskOf(id);
    expect(task?.state).toBe("canceled");
    expect(task?.result).toBeNull();
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
  });
});

describe("work the reviewer refuses", () => {
  async function expectUntouched(id: string, calls: unknown[]) {
    const task = await taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.epoch).toBe(0);
    expect(calls).toHaveLength(0);
  }
  /** Long enough for a looking worker to have claimed anything Board would answer it. */
  const lookingAWhile = () => new Promise((resolve) => setTimeout(resolve, 300));

  it("never claims a review task from a producer other than the trusted one", async () => {
    const { id } = await admitReviewTask(board.impostor);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    // A short wait, so the direct reference below is not queued behind a long one.
    const reviewer = start(analysis, { claimWaitSeconds: 1 });

    await lookingAWhile();
    await expectUntouched(id, calls);
    expect(await reviewer.consider(id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(id, calls);
  });

  it("ignores the trusted producer's tasks outside the review channel, even referenced directly", async () => {
    const { id } = await admitReviewTask(board.bridge, undefined, "review-elsewhere");
    const { analysis, calls } = recordingAnalysis(board.bridge);
    // A short wait, so the direct reference below is not queued behind a long one.
    const reviewer = start(analysis, { claimWaitSeconds: 1 });

    await lookingAWhile();
    await expectUntouched(id, calls);
    // The gateway narrows the reviewer to the review channel: it cannot even read the task.
    expect(await reviewer.consider(id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/review-elsewhere|forbidden|not found/i),
    });
    await expectUntouched(id, calls);
  });

  it("never claims the trusted producer's tasks that are not labelled kind=review", async () => {
    const { task } = await board.bridge.tasks.create("review", {
      text: formatReviewTaskText(reviewRequest()),
      labels: { kind: "triage" },
      noSync: true,
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    // A short wait, so the direct reference below is not queued behind a long one.
    const reviewer = start(analysis, { claimWaitSeconds: 1 });

    await lookingAWhile();
    await expectUntouched(task.id, calls);
    expect(await reviewer.consider(task.id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(task.id, calls);
  });

  it("trusts only the bridge producer actor: another profile of the bridge's principal is claimed, released and logged", async () => {
    // The bridge's principal with another profile: claim-and-wait answers the principal's tasks,
    // so it claims this one, and the re-check refuses its producer.
    const { id } = await admitReviewTask(board.bridgeDeployment.as("triage"));
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const lines: string[] = [];
    start(analysis, { log: (line) => lines.push(line) });

    await until(
      async () => lines,
      (logged) => logged.some((line) => line.startsWith(`task ${id} released:`)),
    );
    const task = await taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.epoch).toBe(1);
    expect(calls).toHaveLength(0);
    expect((await board.bridge.thread(id)).replies).toHaveLength(0);
    // Board keeps answering it first: the worker waits before claiming again.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await taskOf(id))?.epoch).toBe(1);
  });

  it("releases a task the gateway should never answer, forced into claim-and-wait by a fault", async () => {
    const { id } = await admitReviewTask(board.impostor);
    // A faulty gateway answers claim-and-wait with the impostor's task, claimed by ID.
    board.intercept(async ({ method, path, send }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      board.intercept(null);
      return send("POST", `/tasks/${id}/claim`, { lease: 300 });
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const lines: string[] = [];
    start(analysis, { log: (line) => lines.push(line) });

    const released = await until(
      async () => lines,
      (logged) => logged.some((line) => line.startsWith(`task ${id} released:`)),
    );
    expect(released.find((line) => line.startsWith(`task ${id} released:`))).toMatch(
      /not the trusted producer/,
    );
    const task = await taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.epoch).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("fails a trusted task whose review request is unreadable, without reasoning", async () => {
    const { task } = await board.bridge.tasks.create("review", {
      text: 'Review acme/web#1\n\n```review-request\n{"schema":"nope"}\n```',
      labels: { kind: "review" },
      noSync: true,
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis);

    const state = await until(
      () => taskOf(task.id),
      (value) => value?.state === "failed",
    );
    expect(state?.reason).toMatch(/review request is invalid/);
    expect(calls).toHaveLength(0);
  });
});

describe("the reviewer's way to Board: the bridge's Board gateway", () => {
  it("halts as a configuration problem when the gateway rejects the reviewer access key", async () => {
    board.gateway.config.reviewerAccessKey = "another-reviewer-access-key-0123456789";
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const lines: string[] = [];
    start(analysis, { claimWaitSeconds: 1, log: (line) => lines.push(line) });

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.startsWith("halted:")),
    );
    const halted = logged.find((line) => line.startsWith("halted:")) ?? "";
    expect(halted).toMatch(/Board gateway rejected the reviewer access key \(401\)/);
    expect(halted).toMatch(/pnpm factory bridge-access/);
    expect(halted).not.toContain(board.reviewerToken);

    // Halted until restarted: a task admitted once the key matches again stays ready.
    board.gateway.config.reviewerAccessKey = board.reviewerToken;
    const { id } = await admitReviewTask(board.bridge);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await taskOf(id))?.epoch).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("gets repository access from the bridge for the task the gateway claimed for it", async () => {
    const { github, url } = board.gateway.repositoryAccess;
    const request = reviewRequest();
    github.addPullRequest({
      owner: "acme",
      repo: "web",
      repositoryId: request.repository.id,
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    });
    github.install(77, [request.repository.id], { metadata: "read", contents: "read" });
    const { id } = await admitReviewTask(board.bridge, request);
    const remotes: RepositoryRemote[] = [];
    const { analysis } = recordingAnalysis(board.bridge, async ({ taskId, signal }) => {
      const source = bridgeRepositorySource({
        bridgeUrl: url,
        keyFile: board.settings.keyFile,
        taskId,
        repository: { id: request.repository.id, fullName: request.repository.fullName },
        headSha: request.pullRequest.head.sha,
        signal,
      });
      remotes.push(await source.remote({ refresh: false }));
      return failingReview;
    });
    start(analysis);

    await settled(id, "completed");
    expect(remotes).toHaveLength(1);
    expect(remotes[0]?.token).toBe(github.mintedTokens.at(-1));
  });

  it("rides out a gateway outage as a Board outage, then works the task", {
    timeout: 20_000,
  }, async () => {
    let refused = 0;
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      refused += 1;
      board.intercept(null);
      return new Response("bridge unavailable", { status: 503 });
    });
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis);

    await until(
      () => taskOf(id),
      (task) => task?.state === "completed",
      15_000,
    );
    expect(refused).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("asks again when the gateway answers that its session token expired, instead of halting", {
    timeout: 20_000,
  }, async () => {
    let expired = 0;
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      expired += 1;
      board.intercept(null);
      return Response.json(
        { error: { code: "session_expired", message: "the session token expired" } },
        { status: 401 },
      );
    });
    const { id } = await admitReviewTask(board.bridge);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const lines: string[] = [];
    start(analysis, { log: (line) => lines.push(line) });

    await settled(id, "completed");
    expect(expired).toBe(1);
    expect(calls).toHaveLength(1);
    expect(lines.some((line) => line.startsWith("halted:"))).toBe(false);
  });

  it("gets repository access with a paired machine's session token", async () => {
    await board.pair("laptop");
    const credential = reviewerCredential(board.settings);
    expect(credential.mode).toBe("paired");
    const { github, url } = board.gateway.repositoryAccess;
    const request = reviewRequest();
    github.addPullRequest({
      owner: "acme",
      repo: "web",
      repositoryId: request.repository.id,
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    });
    github.install(77, [request.repository.id], { metadata: "read", contents: "read" });
    const { id } = await admitReviewTask(board.bridge, request);
    const remotes: RepositoryRemote[] = [];
    const { analysis } = recordingAnalysis(board.bridge, async ({ taskId, signal }) => {
      const source = bridgeRepositorySource({
        bridgeUrl: url,
        credential,
        taskId,
        repository: { id: request.repository.id, fullName: request.repository.fullName },
        headSha: request.pullRequest.head.sha,
        signal,
      });
      remotes.push(await source.remote({ refresh: false }));
      return failingReview;
    });
    start(analysis);

    await settled(id, "completed");
    expect(remotes[0]?.token).toBe(github.mintedTokens.at(-1));
  });

  it("asks again after a short outage pause, not the release backoff, when Board could not read a claimed task's history", {
    timeout: 20_000,
  }, async () => {
    const { id } = await admitReviewTask(board.bridge);
    let refused = 0;
    board.intercept(({ method, path }) => {
      if (method !== "GET" || !path.includes(id)) return undefined;
      refused += 1;
      board.intercept(null);
      return new Response("bridge unavailable", { status: 503 });
    });
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, { releasedBackoffMs: 60_000 });

    await until(
      () => taskOf(id),
      (task) => task?.state === "completed",
      15_000,
    );
    expect(refused).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

describe("a model the endpoint cannot serve", () => {
  const unavailable = () => {
    throw new Error("model endpoint answered 429: usage_limit_reached");
  };
  const records = async (id: string, kind: string) =>
    (await board.bridge.thread(id)).replies.flatMap((reply) =>
      [...reply.text.matchAll(new RegExp(`\`\`\`${kind}\n([\\s\\S]*?)\n\`\`\``, "g"))].map(
        (match) => JSON.parse(match[1] ?? "{}") as Record<string, unknown>,
      ),
    );

  it("releases a claimed task without an attempt when the model check fails, for another reviewer to take", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const out = recordingAnalysis(board.bridge);
    const outOfUsage = start(out.analysis, {
      findWork: false,
      modelCheck: async () => unavailable(),
    });

    const outcome = await outOfUsage.consider(id);

    expect(outcome).toMatchObject({
      outcome: "released",
      reason: expect.stringMatching(/usage_limit/),
    });
    expect(out.calls).toHaveLength(0);
    expect((await taskOf(id))?.state).toBe("ready");
    expect(await records(id, "review-attempt")).toHaveLength(0);

    const other = recordingAnalysis(board.bridge);
    start(other.analysis, { board: board.reviewerProcess(), modelCheck: async () => {} });
    const task = await settled(id, "completed");
    expect(parseReviewResult(task?.result ?? "").attemptId).toMatch(/-a1$/);
  });

  it("releases the task when a model call fails and the model check fails too; the attempt costs no retry or budget", async () => {
    const { id } = await admitReviewTask(board.bridge);
    let checks = 0;
    const out = recordingAnalysis(board.bridge, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const outOfUsage = start(out.analysis, {
      findWork: false,
      // The check passes when the task is claimed, then the provider runs out mid-review.
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) unavailable();
      },
    });

    expect((await outOfUsage.consider(id)).outcome).toBe("released");
    expect((await taskOf(id))?.state).toBe("ready");
    const [ended] = await records(id, "review-attempt-ended");
    expect(ended).toMatchObject({ outcome: "model-unavailable" });

    // Two transient failures and a report: all three attempts are still there to use.
    let tries = 0;
    const other = recordingAnalysis(board.bridge, async () => {
      tries += 1;
      if (tries < 3) throw new Error("transient");
      return failingReview;
    });
    start(other.analysis, { board: board.reviewerProcess(), modelCheck: async () => {} });
    await settled(id, "completed");
    const attempts = await records(id, "review-attempt");
    expect(attempts).toHaveLength(4);
    // The budget starts at the first attempt that reached the model, not the released one.
    expect(attempts[1]?.budgetStartedAt).toBe(attempts[1]?.startedAt);
    expect(attempts[1]?.budgetStartedAt).not.toBe(attempts[0]?.budgetStartedAt);
  });

  it("counts a failed model call as a normal retry when the model check passes: the task, not the endpoint", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const { analysis } = recordingAnalysis(board.bridge, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    start(analysis, { transientRetries: 0, modelCheck: async () => {} });

    const task = await settled(id, "failed");
    expect(task?.reason).toMatch(/MODEL_CALL_FAILED/);
  });

  it("does not spend the budget while the task waits released through a long outage: the review still runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const { id } = await admitReviewTask(board.bridge);
    let tries = 0;
    let checks = 0;
    const out = recordingAnalysis(board.bridge, async () => {
      tries += 1;
      if (tries === 1) throw new Error("transient");
      throw new ModelCallFailed("Eve session wrun_2 failed (MODEL_CALL_FAILED)");
    });
    const first = start(out.analysis, {
      findWork: false,
      // Passes when claimed; the provider runs out during the second attempt.
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) unavailable();
      },
    });
    expect((await first.consider(id)).outcome).toBe("released");
    expect(await records(id, "review-released")).toHaveLength(1);

    // An outage three times the 20-minute review deadline, while the task waits released.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    const other = recordingAnalysis(board.bridge);
    start(other.analysis, { board: board.reviewerProcess(), modelCheck: async () => {} });
    const task = await settled(id, "completed");

    expect(parseReviewResult(task?.result ?? "").attemptId).toMatch(/-a3$/);
    expect(other.calls).toHaveLength(1);
    const attempts = await records(id, "review-attempt");
    // The released attempt was no retry: the attempt after it has its number.
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 2]);
    const last = attempts[2] ?? {};
    expect(last.budgetStartedAt).toBe(attempts[0]?.budgetStartedAt);
    const budgetMs = Date.parse(String(last.deadlineAt)) - Date.parse(String(last.budgetStartedAt));
    expect(budgetMs).toBeGreaterThan(80 * 60_000 - 5_000);
  });

  it("halts, releasing the task without an attempt, when the model check is refused before an attempt", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const next = await admitReviewTask(board.bridge);
    const lines: string[] = [];
    const out = recordingAnalysis(board.bridge);
    const worker = start(out.analysis, {
      findWork: false,
      log: (line) => lines.push(line),
      modelCheck: async () => {
        throw new ModelCheckRefused(
          "auth",
          "model endpoint answered 401 for m: it refused the reviewer's client key or the provider's login",
          "`pnpm factory model-endpoint`",
          "invalid api key",
        );
      },
    });

    expect(await worker.consider(id)).toMatchObject({ outcome: "released" });
    expect((await taskOf(id))?.state).toBe("ready");
    expect(await records(id, "review-attempt")).toHaveLength(0);
    expect(out.calls).toHaveLength(0);
    // Halted: no more claims, so queued tasks stay ready instead of being released one by one.
    expect(await worker.consider(next.id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/^worker halted: auth failure: model endpoint answered 401/),
    });
    expect((await taskOf(next.id))?.state).toBe("ready");
    const log = lines.join("\n");
    expect(log).toMatch(/halted: auth failure: .*Fix it \(`pnpm factory model-endpoint`\)/);
    // The endpoint's own answer stays in the local log, never on Board.
    expect(log).toMatch(/endpoint said: invalid api key/);
    const thread = await board.bridge.thread(id);
    expect(thread.replies.map((reply) => reply.text).join("\n")).not.toMatch(/invalid api key/);
  });

  it("fails the task and halts when a model call fails and the model check is refused: the operator's setup, not the endpoint", async () => {
    const { id } = await admitReviewTask(board.bridge);
    let checks = 0;
    const out = recordingAnalysis(board.bridge, async () => {
      throw new ModelCallFailed("Eve session wrun_1 failed (MODEL_CALL_FAILED)");
    });
    const worker = start(out.analysis, {
      findWork: false,
      modelCheck: async () => {
        checks += 1;
        if (checks > 1) {
          throw new ModelCheckRefused(
            "config",
            "Model endpoint key is unreadable (ENOENT); run credential bootstrap.",
            "`pnpm factory model-endpoint`",
          );
        }
      },
    });

    expect(await worker.consider(id)).toMatchObject({
      outcome: "failed",
      reason: expect.stringMatching(/^config: Model endpoint key is unreadable/),
    });
    const [evidence] = await records(id, "review-incomplete");
    expect(evidence).toMatchObject({ cause: "config", attempts: [{ outcome: "config" }] });
    const next = await admitReviewTask(board.bridge);
    expect((await worker.consider(next.id)).outcome).toBe("skipped");
  });

  it("claims nothing after a failed model check until a later check passes", async () => {
    const { id } = await admitReviewTask(board.bridge);
    const results = ["fail", "fail", "pass"];
    const seen: string[] = [];
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, {
      modelPauseMs: { min: 20, max: 40 },
      modelCheck: async () => {
        const result = results[seen.length] ?? "pass";
        seen.push(result);
        if (result === "fail") unavailable();
      },
    });

    await settled(id, "completed");
    // Claimed once and released; the paused worker checked again, without a claim, until it passed.
    expect(seen.slice(0, 3)).toEqual(["fail", "fail", "pass"]);
    expect(calls).toHaveLength(1);
  });
});
