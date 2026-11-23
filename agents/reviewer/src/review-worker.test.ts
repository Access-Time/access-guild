import { createHash } from "node:crypto";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import type { Board, MessageView } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ReviewAnalysis,
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
  type ReviewWorker,
  startReviewWorker,
} from "./review-worker.ts";
import {
  admitReviewTask,
  type LocalBoard,
  REVIEWER_PRINCIPAL,
  startLocalBoard,
} from "./test-support/local-board.ts";

const REVIEWER_ACTOR = `${REVIEWER_PRINCIPAL}+reviewer`;

const failingReview: ReviewAnalysisResult = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The defect is visible in the diff." },
  explanation: "Adds a refund path without validating the amount.",
  coverage: { standards: "performed", spec: "unavailable" },
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Zero refund accepted",
      detail: "A zero amount reaches the payment provider.",
      location: { path: "src/payments.py", line: 42 },
    },
  ],
  limitations: ["Static inspection only."],
  sessions: ["ses_review_1"],
};

/** Records each analysis call and what Board said about the task at that moment. */
function recordingAnalysis(
  board: Board,
  answer: (input: ReviewAnalysisInput) => Promise<ReviewAnalysisResult> = async () => failingReview,
) {
  const calls: { input: ReviewAnalysisInput; taskAtStart: MessageView }[] = [];
  const analysis: ReviewAnalysis = async (input) => {
    const { message } = await board.thread(input.taskId);
    calls.push({ input, taskAtStart: message });
    return answer(input);
  };
  return { analysis, calls };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

let board: LocalBoard;
let worker: ReviewWorker | undefined;

beforeEach(async () => {
  board = await startLocalBoard();
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  await board.close();
});

function start(
  analysis: ReviewAnalysis,
  options: { scanIntervalMs?: number; renewIntervalMs?: number } = {},
) {
  worker = startReviewWorker({
    board: board.reviewer,
    channel: "review",
    trustedProducer: board.principals.bridge,
    analysis,
    log: () => {},
    ...options,
  });
  return worker;
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;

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

  it("waits idle without reasoning and wakes on new work through the event feed", async () => {
    const { analysis, calls } = recordingAnalysis(board.bridge);
    start(analysis, { scanIntervalMs: 3_600_000 });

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
    await reviewer.discover();
    expect((await taskOf(id))?.state).toBe("canceled");
    expect((await reviewerReplies(id)).some((reply) => reply.attachments.length > 0)).toBe(false);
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
    await reviewer.discover();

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

  it("never claims a review task from a producer other than the trusted one", async () => {
    const { id } = await admitReviewTask(board.impostor);
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const reviewer = start(analysis);

    await reviewer.discover();
    expect(await reviewer.consider(id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(id, calls);
  });

  it("is not fooled by the bridge's profile name on another principal's task", async () => {
    // Same labels, same request shape, the `github-bridge` profile: a different principal.
    const { id } = await admitReviewTask(board.reviewer.as("github-bridge"));
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const reviewer = start(analysis);

    await reviewer.discover();
    expect(await reviewer.consider(id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(id, calls);
  });

  it("ignores the trusted producer's tasks outside the review channel, even referenced directly", async () => {
    const { id } = await admitReviewTask(board.bridge, undefined, "review-elsewhere");
    const { analysis, calls } = recordingAnalysis(board.bridge);
    const reviewer = start(analysis);

    expect(await reviewer.consider(id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(id, calls);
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
