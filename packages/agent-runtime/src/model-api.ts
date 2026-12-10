import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { agentSecretFiles, readCredential } from "./credentials.ts";

export interface ModelApiConfig {
  baseURL: string;
  modelId: string;
  keyFile: string;
}

export interface ModelCheckConfig extends ModelApiConfig {
  agent: string;
  modelSetting: string;
}

export const MODEL_API_PROVIDER_NAME = "model-api";

export function createModelApiModel(config: ModelApiConfig) {
  const provider = createOpenAICompatible({
    name: MODEL_API_PROVIDER_NAME,
    baseURL: config.baseURL,
    apiKey: () => readCredential(config.keyFile, "Model API key"),
    includeUsage: true,
  });
  return provider(config.modelId);
}

export const DEFAULT_MODEL = "gpt-6.2-sol";

export function agentModelConfig(
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelCheckConfig {
  const modelSetting = `${agent.toUpperCase()}_MODEL`;
  return {
    baseURL: env.MODEL_API_URL ?? "",
    modelId: env[modelSetting] ?? DEFAULT_MODEL,
    keyFile: env.MODEL_KEY_FILE ?? agentSecretFiles(agent).modelKey,
    agent,
    modelSetting,
  };
}

/**
 * The context window an agent gives Eve. Eve compacts the conversation at 90% of it, so it must
 * not be above the window of the model that the model API serves, or the model API refuses
 * requests. The default is a budget below the window of the default model.
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;
export const CONTEXT_WINDOW_BOUNDS = { min: 16_000, max: 2_000_000 };

export function contextWindowSetting(agent: string): string {
  return `${agent.toUpperCase()}_CONTEXT_WINDOW_TOKENS`;
}

export function agentContextWindowTokens(
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const setting = contextWindowSetting(agent);
  const value = env[setting]?.trim() || String(DEFAULT_CONTEXT_WINDOW_TOKENS);
  const tokens = Number(value);
  if (
    !/^\d+$/.test(value) ||
    tokens < CONTEXT_WINDOW_BOUNDS.min ||
    tokens > CONTEXT_WINDOW_BOUNDS.max
  ) {
    throw new Error(
      `${setting} must be a whole number of tokens from ${CONTEXT_WINDOW_BOUNDS.min} to ${CONTEXT_WINDOW_BOUNDS.max} (got "${value}").`,
    );
  }
  return tokens;
}

export function agentModelSettings(agent: string, env: NodeJS.ProcessEnv = process.env) {
  return {
    model: createModelApiModel(agentModelConfig(agent, env)),
    modelContextWindowTokens: agentContextWindowTokens(agent, env),
    defaultTools: false,
  };
}

export class ModelUnavailable extends Error {
  readonly detail: string;

  constructor(message: string, detail = "") {
    super(message);
    this.name = "ModelUnavailable";
    this.detail = detail;
  }
}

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

const MODEL_CHECK_TIMEOUT_MS = 30_000;
const DETAIL_MAX = 300;

export const MODEL_KEY_FIX =
  "`pnpm factory model-api --url <model API URL> --key-file <client key file>` with a client key the model API accepts, or renew the provider login where the model API runs";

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

function connectionCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  return error instanceof Error ? error.name : "unknown";
}
