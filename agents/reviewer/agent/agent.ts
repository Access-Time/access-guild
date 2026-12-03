import { defineAgent } from "eve";
import { DEFAULT_SECRET_FILES } from "../src/credentials.ts";
import { createEndpointModel } from "../src/model-endpoint.ts";

export default defineAgent({
  model: createEndpointModel({
    // Read when the reviewer starts; `pnpm factory up` refuses to start without it.
    baseURL: process.env.MODEL_ENDPOINT_URL ?? "",
    modelId: process.env.REVIEWER_MODEL ?? "gpt-6.2-sol",
    keyFile: process.env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
  }),
  // Conservative budget; the endpoint model is outside the AI Gateway catalog.
  modelContextWindowTokens: 32_000,
  // No framework tools: the model gets only capabilities this package authors.
  defaultTools: false,
  // Keep session history after a turn instead of the private-audience default deletion.
  experimental: { workflow: { retention: "default" } },
});
