import { createEndpointModel } from "@access-guild/agent-runtime/model-endpoint";
import { defineAgent } from "eve";
import { endpointModelConfig } from "../src/model-endpoint.ts";

export default defineAgent({
  model: createEndpointModel(endpointModelConfig()),
  // Conservative budget; the endpoint model is outside the AI Gateway catalog.
  modelContextWindowTokens: 32_000,
  // No framework tools: the model gets only capabilities this package authors.
  defaultTools: false,
  // Keep session history after a turn instead of the private-audience default deletion.
  experimental: { workflow: { retention: "default" } },
});
