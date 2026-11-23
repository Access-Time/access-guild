import { type BridgeConfig, BridgeConfigError } from "./webhook.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new BridgeConfigError(`${name} is not set`);
  return value;
}

/**
 * The bridge's settings from its Vercel project environment, read per delivery. Secrets
 * (`GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`) live only there; errors name the setting,
 * never its value.
 */
export function configFromEnvironment(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const allowedRepositories = required(env, "GITHUB_ALLOWED_REPOSITORIES")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!allowedRepositories.every((name) => REPOSITORY.test(name))) {
    throw new BridgeConfigError("GITHUB_ALLOWED_REPOSITORIES must list owner/name entries");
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
  };
}
