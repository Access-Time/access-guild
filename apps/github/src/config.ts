import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import type { BoardGatewayConfig } from "./board-gateway.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A user login, or an App's bot account `<app slug>[bot]`, which ordinary accounts cannot take. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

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
  const allowedRepositories = required(env, "GITHUB_ALLOWED_REPOSITORIES")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!allowedRepositories.every((name) => REPOSITORY.test(name))) {
    throw new BridgeConfigError("GITHUB_ALLOWED_REPOSITORIES must list owner/name entries");
  }
  const automationAllowlist = (env.GITHUB_REVIEW_AUTOMATION_ALLOWLIST ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!automationAllowlist.every((login) => LOGIN.test(login))) {
    throw new BridgeConfigError("GITHUB_REVIEW_AUTOMATION_ALLOWLIST must list GitHub logins");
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
    automationAllowlist,
    // Compared exactly as Vercel sends it to scheduled runs; checked where it is used.
    ...(env.CRON_SECRET ? { reconciliationSecret: env.CRON_SECRET } : {}),
    ...reviewerAccessKey(env),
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
