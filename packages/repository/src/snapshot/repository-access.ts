import {
  type BoardClient,
  type HeldTask,
  type RepositoryGrant,
  refusalOf,
} from "@access-guild/agent-worker/board-client";
import { z } from "zod";
import type { CiEvidence } from "../repository-snapshot.ts";
import { RepositoryAccessRefused, type RepositorySource } from "./repository-workspace.ts";

const checkRuns = z.object({
  total_count: z.number().int(),
  check_runs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable().optional(),
    }),
  ),
});
const combinedStatus = z.object({
  state: z.string(),
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

export interface HubSourceOptions {
  board: Pick<BoardClient, "repositoryAccess">;
  task: HeldTask;
  repository: { id: number; fullName: string };
  headSha: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

const MAX_CHECKS = 100;
export function hubRepositorySource(options: HubSourceOptions): RepositorySource {
  const send = options.fetch ?? fetch;
  let latest: RepositoryGrant | null = null;

  async function grant(): Promise<RepositoryGrant> {
    options.signal.throwIfAborted();
    let granted: RepositoryGrant;
    try {
      granted = await options.board.repositoryAccess(options.task);
    } catch (error) {
      const refused = refusalOf(error, "repository-refused");
      if (refused) throw new RepositoryAccessRefused(refused.reason);
      throw error;
    }
    if (granted.repository.id !== options.repository.id) {
      throw new RepositoryAccessRefused(
        "the hub granted access to another repository than the task's",
      );
    }
    latest = granted;
    return granted;
  }

  async function getJson<T>(schema: z.ZodType<T>, path: string, token: string, apiUrl: string) {
    const response = await send(`${apiUrl}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "access-guild-agent",
      },
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return schema.parse(await response.json());
  }

  return {
    async remote({ refresh }) {
      const current = refresh || !latest ? await grant() : latest;
      return { url: current.repository.cloneUrl, token: current.token };
    },
    async ci() {
      const { permissions, token, apiUrl } = latest ?? (await grant());
      if (!permissions.checks && !permissions.statuses) {
        return {
          ci: null,
          unavailable:
            "The GitHub App installation does not grant Checks or Commit statuses read, so existing CI results were not read.",
        };
      }
      const commit = `/repos/${options.repository.fullName}/commits/${options.headSha}`;
      const checks: CiEvidence["checks"] = [];
      const parts: string[] = [];
      if (permissions.checks) {
        const runs = await getJson(
          checkRuns,
          `${commit}/check-runs?per_page=${MAX_CHECKS}`,
          token,
          apiUrl,
        );
        checks.push(
          ...runs.check_runs.map((run) => ({
            name: run.name,
            status: run.status,
            conclusion: run.conclusion ?? null,
          })),
        );
        parts.push(`${runs.total_count} check runs`);
      }
      if (permissions.statuses) {
        const status = await getJson(combinedStatus, `${commit}/status`, token, apiUrl);
        checks.push(
          ...status.statuses.map((entry) => ({
            name: entry.context,
            status: entry.state,
            conclusion: null,
          })),
        );
        parts.push(
          `${status.statuses.length} commit status${status.statuses.length === 1 ? "" : "es"} (combined ${status.state})`,
        );
      }
      const failing = checks.filter((check) =>
        ["failure", "timed_out", "cancelled", "action_required", "error"].includes(
          check.conclusion ?? check.status,
        ),
      );
      return {
        ci: {
          source: `GitHub check runs and commit statuses for ${options.headSha.slice(0, 12)}`,
          summary: `${parts.join(" and ")}; ${failing.length} failing${failing.length ? `: ${failing.map((c) => c.name).join(", ")}` : ""}`,
          checks,
        },
      };
    },
  };
}
