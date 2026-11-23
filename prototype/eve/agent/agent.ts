import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent } from "eve";

const proxy = createOpenAICompatible({
  name: "local-proxy",
  baseURL: process.env.PROXY_BASE_URL ?? "http://proxy:8317/v1",
  apiKey: process.env.PROXY_API_KEY ?? "build-placeholder",
  includeUsage: true,
});

export default defineAgent({
  model: proxy(process.env.PROXY_MODEL ?? "gpt-6.1-sol"),
  modelContextWindowTokens: 32_000, // Conservative PoC context budget.
  defaultTools: false,
  experimental: { workflow: { retention: "default" } },
});
