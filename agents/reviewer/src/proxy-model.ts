import { readFileSync } from "node:fs";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

export interface ProxyModelConfig {
  baseURL: string;
  modelId: string;
  keyFile: string;
}

/** Provider name Eve reports as the model identity prefix, e.g. `local-proxy/gpt-6.1-sol`. */
export const PROXY_PROVIDER_NAME = "local-proxy";

function readClientKey(keyFile: string): string {
  let key: string;
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`Proxy client key is unreadable (${code}); run credential bootstrap.`);
  }
  if (key.length === 0) throw new Error("Proxy client key is empty; run credential bootstrap.");
  return key;
}

/**
 * Explicit compatible-provider route to the model proxy. A plain model string would
 * route through Vercel AI Gateway, so the model is always an instance bound to the
 * proxy. There is deliberately no fallback model: proxy failures reach the caller.
 * The client key is read per request and never stored in agent configuration.
 */
export function createProxyModel(config: ProxyModelConfig) {
  const provider = createOpenAICompatible({
    name: PROXY_PROVIDER_NAME,
    baseURL: config.baseURL,
    apiKey: () => readClientKey(config.keyFile),
    includeUsage: true,
  });
  return provider(config.modelId);
}
