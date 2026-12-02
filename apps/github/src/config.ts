import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import type { BoardGatewayConfig } from "./board-gateway.ts";
import { parseAllowedRepositories, RepositoryPolicyError } from "./repository-policy.ts";

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new BridgeConfigError(`${name} is not set`);
  return value;
}

/**
 * The bridge's settings from its Vercel project environment, read per delivery. Secrets
 * (`GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`,
 * `CRON_SECRET`, `REVIEWER_ACCESS_KEY`) live only there; errors name the setting,
 * never its value.
 */
export function configFromEnvironment(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  let allowedRepositories: string[];
  try {
    allowedRepositories = parseAllowedRepositories(required(env, "GITHUB_ALLOWED_REPOSITORIES"));
  } catch (error) {
    if (error instanceof RepositoryPolicyError) throw new BridgeConfigError(error.message);
    throw error;
  }
  const channel = required(env, "BOARD_REVIEW_CHANNEL");
  return {
    webhookSecret: required(env, "GITHUB_WEBHOOK_SECRET"),
    appId: required(env, "GITHUB_APP_ID"),
    // Environment variable editors often keep a pasted PEM's newlines as `\n`.
    privateKey: required(env, "GITHUB_APP_PRIVATE_KEY").replaceAll("\\n", "\n"),
    allowedRepositories,
    reviewChannel: channel,
    githubApiUrl: (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/+$/, ""),
    // Compared exactly as Vercel sends it to scheduled runs; checked where it is used.
    ...(env.CRON_SECRET ? { scheduledRunSecret: env.CRON_SECRET } : {}),
    ...reviewerAccessKey(env),
    ...(env.BOARD_REVIEWER_ACTOR?.trim() ? { reviewerActor: env.BOARD_REVIEWER_ACTOR.trim() } : {}),
  };
}

/**
 * The Board gateway's settings, read per request: the review channel it narrows every call to,
 * and `REVIEWER_ACCESS_KEY`, checked where it is used. It needs no GitHub settings.
 */
export function boardGatewayConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): BoardGatewayConfig {
  return {
    reviewChannel: required(env, "BOARD_REVIEW_CHANNEL"),
    ...reviewerAccessKey(env),
  };
}

/** `REVIEWER_ACCESS_KEY` when set; each route checks it where it is used. */
function reviewerAccessKey(env: NodeJS.ProcessEnv): { reviewerAccessKey?: string } {
  return env.REVIEWER_ACCESS_KEY ? { reviewerAccessKey: env.REVIEWER_ACCESS_KEY } : {};
}
