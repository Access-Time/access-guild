import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { refuse } from "../board/refusal.ts";
import {
  GitHubAccessDenied,
  type GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
} from "./github-app.ts";
import type { GitHubConfig } from "./github-config.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";

export const REPOSITORY_ACCESS_DEADLINE_MS = 8_000;

const REQUIRED = "contents";
const OPTIONAL_READS = ["metadata", "pull_requests", "issues", "checks", "statuses"] as const;

export type RepositoryHolder = {
  machine: string;
  role: AgentRole;
  taskId: string;
  repository: { id: number; fullName: string; url: string };
};

export type RepositoryGrant = {
  token: string;
  expiresAt: string;
  repository: { id: number; fullName: string; cloneUrl: string };
  permissions: Record<string, "read">;
  apiUrl: string;
};

export type RepositoryAccessLog = (entry: Record<string, unknown>) => void;

export async function grantRepositoryAccess(
  holder: RepositoryHolder,
  { config, github, log }: { config: GitHubConfig; github: GitHubApp; log: RepositoryAccessLog },
): Promise<RepositoryGrant> {
  const { repository } = holder;
  if (!isRepositoryEnabled(config.allowedRepositories, repository.fullName)) {
    refuse("repository-refused", `${repository.fullName} is not an enabled repository`);
  }
  try {
    const installation = await github.repositoryInstallationGrant(repository.fullName);
    if (!installation.permissions[REQUIRED]) {
      refuse(
        "repository-refused",
        "the App installation lacks Contents read; grant Repository contents: Read-only in the App settings",
      );
    }
    const permissions: Record<string, "read"> = { [REQUIRED]: "read" };
    for (const name of OPTIONAL_READS) {
      if (installation.permissions[name]) permissions[name] = "read";
    }
    const { token, expiresAt } = await github.readToken(
      installation.id,
      repository.id,
      permissions,
    );
    log({
      event: "repository-access",
      outcome: "granted",
      machine: holder.machine,
      role: holder.role,
      taskId: holder.taskId,
      repository: repository.fullName,
      permissions,
      expiresAt,
    });
    return {
      token,
      expiresAt,
      repository: {
        id: repository.id,
        fullName: repository.fullName,
        cloneUrl: `${repository.url}.git`,
      },
      permissions,
      apiUrl: config.apiUrl,
    };
  } catch (error) {
    if (error instanceof GitHubAccessDenied) {
      refuse(
        "repository-refused",
        "the App installation cannot reach the repository (not installed, uninstalled or not selected)",
      );
    }
    if (error instanceof GitHubAppRejected) refuse("hub-misconfigured", error.message);
    if (error instanceof GitHubUnavailable) {
      refuse("github-unavailable", `GitHub unavailable (${error.message}); retry`);
    }
    throw error;
  }
}
