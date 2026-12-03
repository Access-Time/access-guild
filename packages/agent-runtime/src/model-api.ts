import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { readCredential } from "./credentials.ts";

export interface ModelApiConfig {
  baseURL: string;
  modelId: string;
  keyFile: string;
}

/** What the model check needs beyond the model route: names its messages give the operator. */
export interface ModelCheckConfig extends ModelApiConfig {
  /** The agent whose client key the model API may refuse, e.g. `reviewer`. */
  agent: string;
  /** The setting that selects the model, e.g. `REVIEWER_MODEL`. */
  modelSetting: string;
}

/** Provider name Eve reports as the model identity prefix, e.g. `model-api/gpt-6.1-sol`. */
export const MODEL_API_PROVIDER_NAME = "model-api";

/**
 * Explicit compatible-provider route to the model API. A plain model string would
 * route through Vercel AI Gateway, so the model is always an instance bound to the
 * model API. There is deliberately no fallback model: model API failures reach the caller.
 * The client key is read per request and never stored in agent configuration.
 */
export function createModelApiModel(config: ModelApiConfig) {
  const provider = createOpenAICompatible({
    name: MODEL_API_PROVIDER_NAME,
    baseURL: config.baseURL,
    apiKey: () => readCredential(config.keyFile, "Model API key"),
    includeUsage: true,
  });
  return provider(config.modelId);
}

/**
 * The model API cannot serve the model now: no connection, no answer in time, or an answer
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
 * The model check cannot pass until the operator acts: `auth` when the model API refused the
 * client key (401/403), `config` when the key is unreadable or the model API refused the request.
 * The message names the cause, never the key or the model API's raw answer; `fix` is what the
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
/** The most of the model API's own answer kept for the local log, after redaction. */
const DETAIL_MAX = 300;

/** What the operator runs when the model API refuses the agent's client key. */
export const MODEL_KEY_FIX =
  "`pnpm factory model-api --url <model API URL> --key-file <client key file>` with a client key the model API accepts, or renew the provider login where the model API runs";

/**
 * Sends the model one tiny request through the model API, so the agent knows the model can
 * serve its work before it starts. It sends no output-token limit: the agent's requests send
 * none either, so a model API that serves them accepts the check too, whichever of `max_tokens`
 * or `max_completion_tokens` it wants.
 *
 * It throws a classified error, never the model API's raw answer in its message:
 * - {@link ModelUnavailable} when the model API cannot serve the model now (no connection, no
 *   answer within 30 s, 408, 429 or 5xx). The task is released and the check runs again later.
 * - {@link ModelCheckRefused} `config` when the client key cannot be read, or the model API
 *   refuses the request itself (another 4xx: an unknown model, a request it rejects); `auth` on
 *   401 or 403. No later check can pass until the operator acts.
 * A redacted excerpt of the model API's answer goes in the error's `detail`, for local logs only.
 */
export async function checkModel(
  config: ModelCheckConfig,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  let key: string;
  try {
    key = readCredential(config.keyFile, "Model API key");
  } catch (error) {
    throw new ModelCheckRefused(
      "config",
      error instanceof Error ? error.message : "Model API key is unreadable",
      "`pnpm factory model-api --url <model API URL> --key-file <client key file>`",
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
        `model API did not answer the model check within ${MODEL_CHECK_TIMEOUT_MS / 1000}s`,
      );
    }
    throw new ModelUnavailable(`model API unreachable (${connectionCode(error)})`);
  }
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const detail = redacted(await response.text().catch(() => ""), key);
  const status = response.status;
  const answered = `model API answered ${status} for ${config.modelId}`;
  if (status === 401 || status === 403) {
    throw new ModelCheckRefused(
      "auth",
      `${answered}: it refused the ${config.agent}'s client key or the provider's login`,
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
    `check \`${config.modelSetting}\` against the models the model API serves, and its URL (\`pnpm factory model-api\`)`,
    detail,
  );
}

/** The model API's answer for a local log: the error message when JSON, the key never kept. */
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
