import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { readCredential } from "./credentials.ts";

export interface EndpointModelConfig {
  baseURL: string;
  modelId: string;
  keyFile: string;
}

/** Provider name Eve reports as the model identity prefix, e.g. `model-endpoint/gpt-6.1-sol`. */
export const ENDPOINT_PROVIDER_NAME = "model-endpoint";

/**
 * Explicit compatible-provider route to the model endpoint. A plain model string would
 * route through Vercel AI Gateway, so the model is always an instance bound to the
 * model endpoint. There is deliberately no fallback model: endpoint failures reach the caller.
 * The client key is read per request and never stored in agent configuration.
 */
export function createEndpointModel(config: EndpointModelConfig) {
  const provider = createOpenAICompatible({
    name: ENDPOINT_PROVIDER_NAME,
    baseURL: config.baseURL,
    apiKey: () => readCredential(config.keyFile, "Model endpoint key"),
    includeUsage: true,
  });
  return provider(config.modelId);
}
