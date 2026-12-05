import { agentModelSettings } from "@access-guild/agent-runtime/model-api";
import { defineAgent } from "eve";

const SESSION_IDLE_MS = 10 * 60_000;

export default defineAgent({
  ...agentModelSettings("explainer"),
  limits: { sessionTimeoutMs: SESSION_IDLE_MS },
  experimental: { workflow: { retention: 0 } },
});
