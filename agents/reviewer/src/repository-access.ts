import { z } from "zod";
import { readCredential } from "./credentials.ts";
import { RepositoryAccessRefused, type RepositorySource } from "./repository-workspace.ts";
import type { CiEvidence } from "./review-snapshot.ts";

/** Repository access is not set up: the bridge URL or the reviewer access key is missing. */
export class RepositoryAccessUnconfigured extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryAccessUnconfigured";
  }
}

const grantResponse = z.object({
  token: z.string().min(1),
  expiresAt: z.string(),
  repository: z.object({ id: z.number().int(), fullName: z.string(), cloneUrl: z.string().url() }),
  permissions: z.record(z.string(), z.string()),
  apiUrl: z.string().url().optional(),
});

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

export interface BridgeSourceOptions {
  /** The bridge's `POST /api/github/repository-access` URL (`GITHUB_BRIDGE_URL`). */
  bridgeUrl: string;
  /** The mounted reviewer access key, read at each request. */
  keyFile: string;
  /** The review task the reviewer holds; the bridge derives the repository from it. */
  taskId: string;
  repository: { id: number; fullName: string };
  headSha: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

const MAX_CHECKS = 100;

/**
 * Repository access through the GitHub bridge: a read-only, single-repository installation token
 * for the review task this reviewer holds, asked for when a remote is needed and again after the
 * remote refused it. The token lives in memory for one preparation; it is never written to disk,
 * Board, model context, reports or logs. The same token reads the head commit's existing CI
 * results when the installation granted check and status reads.
 */
export function bridgeRepositorySource(options: BridgeSourceOptions): RepositorySource {
  const send = options.fetch ?? fetch;
  let latest: z.infer<typeof grantResponse> | null = null;

  async function grant() {
    if (!options.bridgeUrl) {
      throw new RepositoryAccessUnconfigured(
        "GITHUB_BRIDGE_URL is not set; run `pnpm factory bridge-access`",
      );
    }
    let key: string;
    try {
      key = readCredential(options.keyFile, "Reviewer access key");
    } catch (error) {
      throw new RepositoryAccessUnconfigured(
        `${(error as Error).message} Set it with \`pnpm factory bridge-access\`.`,
      );
    }
    let response: Response;
    try {
      response = await send(options.bridgeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ taskId: options.taskId }),
        signal: options.signal,
      });
    } catch (error) {
      throw new Error(`GitHub bridge unreachable: ${(error as Error).name}`);
    }
    const body = (await response.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 300) : "";
    if (response.status === 401 || response.status === 403) {
      throw new RepositoryAccessRefused(
        `GitHub bridge refused repository access (${response.status}${reason ? `: ${reason}` : ""})`,
      );
    }
    if (!response.ok) {
      throw new Error(`GitHub bridge answered ${response.status}${reason ? `: ${reason}` : ""}`);
    }
    const parsed = grantResponse.safeParse(body);
    if (!parsed.success) throw new Error("GitHub bridge sent an unexpected repository grant");
    if (parsed.data.repository.id !== options.repository.id) {
      throw new RepositoryAccessRefused(
        "GitHub bridge granted access to another repository than the review task's",
      );
    }
    latest = parsed.data;
    return parsed.data;
  }

  async function github<T>(schema: z.ZodType<T>, path: string, token: string, apiUrl: string) {
    const response = await send(`${apiUrl}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "access-guild-reviewer",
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
      const current = latest ?? (await grant());
      const { permissions, token } = current;
      const apiUrl = current.apiUrl ?? "https://api.github.com";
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
        const runs = await github(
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
        const status = await github(combinedStatus, `${commit}/status`, token, apiUrl);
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
