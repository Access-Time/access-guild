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

/**
 * The model endpoint cannot serve the model now: no connection, no answer in time, or an answer
 * that a later check may not repeat. The message is classified; `detail` is for local logs only.
 */
export class ModelUnavailable extends Error {
  readonly detail: string;

  constructor(message: string, detail = "") {
    super(message);
    this.name = "ModelUnavailable";
    this.detail = detail;
  }
}

/**
 * The model check cannot pass until the operator acts: `auth` when the endpoint refused the
 * client key (401/403), `config` when the key is unreadable or the endpoint refused the request.
 * The message names the cause, never the key or the endpoint's raw answer; `fix` is what the
 * operator runs, and `detail` is for local logs only.
 */
export class ModelCheckRefused extends Error {
  readonly kind: "auth" | "config";
  readonly fix: string;
  readonly detail: string;

  constructor(kind: "auth" | "config", message: string, fix: string, detail = "") {
    super(message);
    this.name = "ModelCheckRefused";
    this.kind = kind;
    this.fix = fix;
    this.detail = detail;
  }
}

/** How long one model check may take before it counts as a failure. */
const MODEL_CHECK_TIMEOUT_MS = 30_000;
/** The most of the endpoint's own answer kept for the local log, after redaction. */
const DETAIL_MAX = 300;

/** What the operator runs when the model endpoint refuses the reviewer's client key. */
export const MODEL_KEY_FIX =
  "`pnpm factory model-endpoint --url <endpoint URL> --key-file <client key file>` with a client key the model endpoint accepts, or renew the provider login where the model endpoint runs";

/**
 * Sends the model one tiny request through the model endpoint, so the reviewer knows the model
 * can serve a review before it starts one. It sends no output-token limit: review requests send
 * none either, so an endpoint that serves reviews accepts the check too, whichever of
 * `max_tokens` or `max_completion_tokens` it wants.
 *
 * It throws a classified error, never the endpoint's raw answer in its message:
 * - {@link ModelUnavailable} when the endpoint cannot serve the model now (no connection, no
 *   answer within 30 s, 408, 429 or 5xx). The task is released and the check runs again later.
 * - {@link ModelCheckRefused} `config` when the client key cannot be read, or the endpoint
 *   refuses the request itself (another 4xx: an unknown model, a request it rejects); `auth` on
 *   401 or 403. No later check can pass until the operator acts.
 * A redacted excerpt of the endpoint's answer goes in the error's `detail`, for local logs only.
 */
export async function checkModel(
  config: EndpointModelConfig,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  let key: string;
  try {
    key = readCredential(config.keyFile, "Model endpoint key");
  } catch (error) {
    throw new ModelCheckRefused(
      "config",
      error instanceof Error ? error.message : "Model endpoint key is unreadable",
      "`pnpm factory model-endpoint --url <endpoint URL> --key-file <client key file>`",
    );
  }
  const timeout = AbortSignal.timeout(MODEL_CHECK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${config.baseURL.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.modelId,
        messages: [{ role: "user", content: "Reply with OK." }],
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) {
      throw new ModelUnavailable(
        `model endpoint did not answer the model check within ${MODEL_CHECK_TIMEOUT_MS / 1000}s`,
      );
    }
    throw new ModelUnavailable(`model endpoint unreachable (${connectionCode(error)})`);
  }
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const detail = redacted(await response.text().catch(() => ""), key);
  const status = response.status;
  const answered = `model endpoint answered ${status} for ${config.modelId}`;
  if (status === 401 || status === 403) {
    throw new ModelCheckRefused(
      "auth",
      `${answered}: it refused the reviewer's client key or the provider's login`,
      MODEL_KEY_FIX,
      detail,
    );
  }
  if (status === 408 || status === 429 || status >= 500) {
    throw new ModelUnavailable(
      `${answered}: ${status === 429 ? "rate or usage limit" : "cannot serve it now"}`,
      detail,
    );
  }
  throw new ModelCheckRefused(
    "config",
    `${answered}: it refused the request for this model`,
    "check `REVIEWER_MODEL` against the models the model endpoint serves, and its URL (`pnpm factory model-endpoint`)",
    detail,
  );
}

/** The endpoint's answer for a local log: the error message when JSON, the key never kept. */
function redacted(said: string, key: string): string {
  let message = said;
  try {
    const parsed = JSON.parse(said) as { error?: { message?: unknown } | string };
    const error = parsed.error;
    message = String(typeof error === "string" ? error : (error?.message ?? said));
  } catch {}
  return message
    .split(key)
    .join("[redacted]")
    .replace(/(bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, DETAIL_MAX);
}

/** A failed connection's system code (`ECONNREFUSED`, `ENOTFOUND`), never a URL or a header. */
function connectionCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  return error instanceof Error ? error.name : "unknown";
}
