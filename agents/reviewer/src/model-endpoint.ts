import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { DEFAULT_SECRET_FILES, readCredential } from "./credentials.ts";

export interface EndpointModelConfig {
  baseURL: string;
  modelId: string;
  keyFile: string;
}

/** The model endpoint settings the reviewer runs with; the review and the model check share them. */
export function endpointModelConfig(env: NodeJS.ProcessEnv = process.env): EndpointModelConfig {
  return {
    // Read when the reviewer starts; `pnpm factory up` refuses to start without it.
    baseURL: env.MODEL_ENDPOINT_URL ?? "",
    modelId: env.REVIEWER_MODEL ?? "gpt-6.2-sol",
    keyFile: env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
  };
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

/** How long one model check may take before it counts as a failure. */
const MODEL_CHECK_TIMEOUT_MS = 30_000;

/**
 * Sends the model one tiny request through the model endpoint, so the reviewer knows the model
 * can serve a review before it starts one. Throws, naming the endpoint's answer, when it cannot
 * (a provider out of usage, a login gone, the endpoint down). Never echoes the client key.
 */
export async function checkModel(
  config: EndpointModelConfig,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const timeout = AbortSignal.timeout(MODEL_CHECK_TIMEOUT_MS);
  const response = await fetchImpl(`${config.baseURL.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${readCredential(config.keyFile, "Model endpoint key")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: config.modelId,
      messages: [{ role: "user", content: "Reply with OK." }],
      max_tokens: 16,
    }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const said = await response.text().catch(() => "");
  let message = said;
  try {
    const parsed = JSON.parse(said) as { error?: { message?: unknown } | string };
    const error = parsed.error;
    message = String(typeof error === "string" ? error : (error?.message ?? said));
  } catch {}
  throw new Error(
    `model endpoint answered ${response.status} for ${config.modelId}: ${message.replace(/\s+/g, " ").slice(0, 300)}`,
  );
}
