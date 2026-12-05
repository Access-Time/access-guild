import { defineAgent } from "eve";
import { agentSettings } from "../src/model/agent-settings.ts";

const SESSION_IDLE_MS = 10 * 60_000;

export default defineAgent({
  ...agentSettings(),
  limits: { sessionTimeoutMs: SESSION_IDLE_MS },
  experimental: { workflow: { retention: 0 } },
});
