import { defineInstrumentation } from "eve/instrumentation";
import { type BoardRuntime, startBoardRuntime } from "../../src/board-runtime.ts";

let runtime: BoardRuntime | null = null;

/**
 * The reviewer's Board lifecycle, started with the Eve server. Instrumentation is Eve's only
 * hook that runs once at server startup and at shutdown, so the deterministic lifecycle lives
 * here rather than in a separate runner: it finds ready review tasks through Board's
 * claim-and-wait and starts review sessions only after claiming one. It observes no events.
 */
export default defineInstrumentation({
  tracePolicy: () => ({ emit: false }),
  setup: () => {
    runtime = startBoardRuntime();
  },
  shutdown: async () => {
    await runtime?.stop();
  },
});
