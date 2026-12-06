import { parseAllowedRepositories, RepositoryPolicyError } from "./repository-policy.ts";

export class HubConfigError extends Error {}

export interface GitHubConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
  allowedRepositories: readonly string[];
  apiUrl: string;
}

export type HubEnvironment = Readonly<Record<string, string | undefined>>;

const DEFAULT_API_URL = "https://api.github.com";

function required(env: HubEnvironment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new HubConfigError(`${name} is not set`);
  return value;
}

function apiUrl(env: HubEnvironment): string {
  const value = (env.GITHUB_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
  const protocol = URL.parse(value)?.protocol;
  if (protocol !== "https:" && protocol !== "http:") {
    throw new HubConfigError("GITHUB_API_URL is not an http or https URL");
  }
  return value;
}

export function gitHubConfig(env: HubEnvironment): GitHubConfig {
  let allowedRepositories: string[];
  try {
    allowedRepositories = parseAllowedRepositories(required(env, "GITHUB_ALLOWED_REPOSITORIES"));
  } catch (error) {
    if (error instanceof RepositoryPolicyError) throw new HubConfigError(error.message);
    throw error;
  }
  return {
    appId: required(env, "GITHUB_APP_ID"),
    privateKey: required(env, "GITHUB_APP_PRIVATE_KEY").replaceAll("\\n", "\n"),
    webhookSecret: required(env, "GITHUB_WEBHOOK_SECRET"),
    allowedRepositories,
    apiUrl: apiUrl(env),
  };
}
