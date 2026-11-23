import { defineAgent } from "eve";
import { DEFAULT_SECRET_FILES } from "../src/credentials.ts";
import { createProxyModel } from "../src/proxy-model.ts";

export default defineAgent({
  model: createProxyModel({
    baseURL: process.env.PROXY_BASE_URL ?? "http://proxy:8317/v1",
    modelId: process.env.REVIEWER_MODEL ?? "gpt-6.1-sol",
    keyFile: process.env.PROXY_KEY_FILE ?? DEFAULT_SECRET_FILES.proxyKey,
  }),
  // Conservative budget; the proxy model is outside the AI Gateway catalog.
  modelContextWindowTokens: 32_000,
  // No framework tools: the model gets only capabilities this package authors.
  defaultTools: false,
  // Keep session history after a turn instead of the private-audience default deletion.
  experimental: { workflow: { retention: "default" } },
});
