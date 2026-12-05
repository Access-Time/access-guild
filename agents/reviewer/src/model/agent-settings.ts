import { createModelApiModel } from "@access-guild/agent-runtime/model-api";
import { modelApiConfig } from "./model-api.ts";

export const agentSettings = () => ({
  model: createModelApiModel(modelApiConfig()),
  modelContextWindowTokens: 32_000,
  defaultTools: false,
});
