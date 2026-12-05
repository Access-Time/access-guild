import type { Board, MessageView } from "@vercel/board";
import type {
  ReviewAnalysis,
  ReviewAnalysisInput,
  ReviewAnalysisResult,
} from "../src/board/review-worker.ts";

/** A performed review whose code verdict is FAIL: a successful review, not a failed task. */
export const failingReview: ReviewAnalysisResult = {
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
  inspection: { files: ["src/payments.py"], gaps: [] },
};

/** Records each analysis call and what Board said about the task at that moment. */
export function recordingAnalysis(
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

/** Polls `read` until `done` holds, failing after `ms` of real time. */
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 10_000,
): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (performance.now() > deadline) {
      throw new Error(`condition not met: ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Resolves when `signal` aborts, with its reason. */
export const aborted = (signal: AbortSignal) =>
  new Promise<unknown>((resolve) =>
    signal.aborted
      ? resolve(signal.reason)
      : signal.addEventListener("abort", () => resolve(signal.reason), { once: true }),
  );
