import { createEndpointModel } from "@access-guild/agent-runtime/model-endpoint";
import { defineAgent } from "eve";
import { endpointModelConfig } from "../src/model-endpoint.ts";

/** Idle time after a session's last turn before Eve ends it and deletes its content. */
const SESSION_IDLE_MS = 10 * 60_000;

export default defineAgent({
  model: createEndpointModel(endpointModelConfig()),
  // Conservative budget; the endpoint model is outside the AI Gateway catalog.
  modelContextWindowTokens: 32_000,
  // No framework tools: the model gets only capabilities this package authors.
  defaultTools: false,
  // Every review starts clean: a session idle for this long after its last turn ends, and
  // retention 0 deletes its stored content then. The reviewer reads each turn while the
  // session is still active, so nothing it needs is deleted.
  limits: { sessionTimeoutMs: SESSION_IDLE_MS },
  experimental: { workflow: { retention: 0 } },
});
