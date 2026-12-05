import { agentWorkerInstrumentation } from "@access-guild/agent-worker";
import { defineInstrumentation } from "eve/instrumentation";
import { explainer } from "../../src/explainer.ts";

export default defineInstrumentation(agentWorkerInstrumentation(explainer));
