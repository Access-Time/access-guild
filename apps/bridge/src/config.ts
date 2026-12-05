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

export function configFromEnvironment(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  let allowedRepositories: string[];
  try {
    allowedRepositories = parseAllowedRepositories(required(env, "GITHUB_ALLOWED_REPOSITORIES"));
  } catch (error) {
    if (error instanceof RepositoryPolicyError) throw new BridgeConfigError(error.message);
    throw error;
  }
  const channel = required(env, "BOARD_CHANNEL");
  return {
    webhookSecret: required(env, "GITHUB_WEBHOOK_SECRET"),
    appId: required(env, "GITHUB_APP_ID"),
    privateKey: required(env, "GITHUB_APP_PRIVATE_KEY").replaceAll("\\n", "\n"),
    allowedRepositories,
    boardChannel: channel,
    githubApiUrl: (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/+$/, ""),
    ...agentAccess(env),
    ...(env.BOARD_REVIEWER_ACTOR?.trim() ? { reviewerActor: env.BOARD_REVIEWER_ACTOR.trim() } : {}),
    ...(env.BOARD_EXPLAINER_ACTOR?.trim()
      ? { explainerActor: env.BOARD_EXPLAINER_ACTOR.trim() }
      : {}),
  };
}

export function boardGatewayConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): BoardGatewayConfig {
  return {
    boardChannel: required(env, "BOARD_CHANNEL"),
    ...agentAccess(env),
  };
}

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

function agentAccess(env: NodeJS.ProcessEnv): { agentAdminSecret?: string } {
  return env.AGENT_ADMIN_SECRET ? { agentAdminSecret: env.AGENT_ADMIN_SECRET } : {};
}
