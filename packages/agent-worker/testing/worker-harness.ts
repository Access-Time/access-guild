import type { Board, MessageView } from "@vercel/board";
import type { AttemptInput, RunAttempt } from "../src/board/attempt.ts";

export function recordingAnalysis<Request, Output>(
  board: Board,
  answer: (input: AttemptInput<Request>) => Promise<Output>,
) {
  const calls: { input: AttemptInput<Request>; taskAtStart: MessageView }[] = [];
  const analysis: RunAttempt<Request, Output> = async (input) => {
    const { message } = await board.thread(input.taskId);
    calls.push({ input, taskAtStart: message });
    return answer(input);
  };
  return { analysis, calls };
}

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

export const aborted = (signal: AbortSignal) =>
  new Promise<unknown>((resolve) =>
    signal.aborted
      ? resolve(signal.reason)
      : signal.addEventListener("abort", () => resolve(signal.reason), { once: true }),
  );
