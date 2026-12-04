import type { AgentLifecycle } from "@access-guild/agent-runtime/agent-lifecycle";
import { defineInstrumentation } from "eve/instrumentation";
import { startReviewerLifecycle } from "../../src/reviewer-lifecycle.ts";

let lifecycle: AgentLifecycle | null = null;

export default defineInstrumentation({
  tracePolicy: () => ({ emit: false }),
  setup: () => {
    lifecycle = startReviewerLifecycle();
  },
  shutdown: async () => {
    await lifecycle?.stop();
  },
});
