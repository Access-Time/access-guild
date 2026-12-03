import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import { DEFAULT_REGISTRY_CHANNEL } from "./agent-registry.ts";
import type { AgentsConfig } from "./agents.ts";
import type { BoardGatewayConfig } from "./board-gateway.ts";
import { parseAllowedRepositories, RepositoryPolicyError } from "./repository-policy.ts";

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new BridgeConfigError(`${name} is not set`);
  return value;
}

/**
 * The bridge's settings from its Vercel project environment, read per delivery. Secrets
 * (`GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `CRON_SECRET`, `AGENT_ADMIN_SECRET` and
 * the legacy `REVIEWER_ACCESS_KEY`) live only there; errors name the setting, never its value.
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
    ...agentAccess(env),
    ...(env.BOARD_REVIEWER_ACTOR?.trim() ? { reviewerActor: env.BOARD_REVIEWER_ACTOR.trim() } : {}),
  };
}

/**
 * The Board gateway's settings, read per request: the review channel it narrows every call to,
 * and the agent credentials (`AGENT_ADMIN_SECRET`, the legacy `REVIEWER_ACCESS_KEY`), checked
 * where they are used. It needs no GitHub settings.
 */
export function boardGatewayConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): BoardGatewayConfig {
  return {
    reviewChannel: required(env, "BOARD_REVIEW_CHANNEL"),
    ...agentAccess(env),
  };
}

/**
 * The agent pairing routes' settings, read per request: `AGENT_ADMIN_SECRET`, checked where it is
 * used, and the agent registry channel (`BOARD_AGENT_REGISTRY_CHANNEL`, `agents` by default).
 */
export function agentsConfigFromEnvironment(env: NodeJS.ProcessEnv = process.env): AgentsConfig {
  const channel = env.BOARD_AGENT_REGISTRY_CHANNEL?.trim() || DEFAULT_REGISTRY_CHANNEL;
  if (!/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(channel)) {
    throw new BridgeConfigError("BOARD_AGENT_REGISTRY_CHANNEL is not a Board channel path");
  }
  return {
    registryChannel: channel,
    ...(env.AGENT_ADMIN_SECRET ? { agentAdminSecret: env.AGENT_ADMIN_SECRET } : {}),
  };
}

/** `AGENT_ADMIN_SECRET` and the legacy `REVIEWER_ACCESS_KEY` when set; each route checks them. */
function agentAccess(env: NodeJS.ProcessEnv): {
  agentAdminSecret?: string;
  reviewerAccessKey?: string;
} {
  return {
    ...(env.AGENT_ADMIN_SECRET ? { agentAdminSecret: env.AGENT_ADMIN_SECRET } : {}),
    ...(env.REVIEWER_ACCESS_KEY ? { reviewerAccessKey: env.REVIEWER_ACCESS_KEY } : {}),
  };
}
