import { vi } from "vitest";
import type { GitHubDouble } from "./github-double.ts";

export const WEBHOOK_SECRET = "webhook-secret-for-tests-0123456789";

export type GitHubSettings = Partial<
  Record<
    | "GITHUB_APP_ID"
    | "GITHUB_APP_PRIVATE_KEY"
    | "GITHUB_WEBHOOK_SECRET"
    | "GITHUB_ALLOWED_REPOSITORIES"
    | "GITHUB_API_URL",
    string | undefined
  >
>;

export function connectGitHubDouble(github: GitHubDouble, settings: GitHubSettings = {}): void {
  vi.stubGlobal("fetch", github.fetch);
  const values: GitHubSettings = {
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_ALLOWED_REPOSITORIES: "acme/web",
    GITHUB_API_URL: github.url,
    ...settings,
  };
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
}

export function disconnectGitHubDouble(): void {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}
