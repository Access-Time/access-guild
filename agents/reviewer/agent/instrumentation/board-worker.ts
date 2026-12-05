import { agentWorkerInstrumentation } from "@access-guild/agent-worker";
import { defineInstrumentation } from "eve/instrumentation";
import { reviewer } from "../../src/reviewer.ts";

export default defineInstrumentation(agentWorkerInstrumentation(reviewer));
