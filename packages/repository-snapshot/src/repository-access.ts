import { z } from "zod";
import { SourceUnavailable } from "./public-page.ts";
import type { CiEvidence } from "./repository-snapshot.ts";
import {
  type GitHubReader,
  RepositoryAccessRefused,
  type RepositorySource,
} from "./repository-workspace.ts";

/**
 * Repository access is not set up for this reviewer: the bridge URL or the reviewer access key is
 * missing, or the bridge rejects the key. No task can be served until the operator fixes it.
 */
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
  /**
   * The bearer the bridge accepts, at each request: a paired machine's session token or the
   * legacy reviewer access key (a mounted secret, never kept). Throws with a message naming the
   * unusable credential, without echoing it, when it is missing, malformed or refused; throws
   * `BridgeCredentialUnavailable` when it cannot be had now but may be later.
   */
  accessKey: () => string | Promise<string>;
  /** What the operator does when the bridge refuses the bearer (401); the legacy key's fix by default. */
  refusedFix?: string;
  /** The review task the reviewer holds; the bridge derives the repository from it. */
  taskId: string;
  repository: { id: number; fullName: string };
  headSha: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

const MAX_CHECKS = 100;
const MAX_COMMENTS = 30;
const MAX_TEXT = 60_000;

const issueResponse = z.object({
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  updated_at: z.string(),
});
const commentsResponse = z.array(
  z.object({
    user: z.object({ login: z.string() }).nullable().optional(),
    body: z.string().nullable().optional(),
    created_at: z.string(),
  }),
);
const pullResponse = z.object({
  title: z.string(),
  body: z.string().nullable().optional(),
  updated_at: z.string(),
});
const fileResponse = z.union([
  z.object({
    type: z.string(),
    encoding: z.string().optional(),
    content: z.string().optional(),
    sha: z.string(),
  }),
  z.array(z.unknown()),
]);

/** The bearer could not be had now (the bridge's session route did not answer): retry later. */
export class BridgeCredentialUnavailable extends Error {}

/** GitHub refused or lacks the content: a reason to disclose, not a failure to retry. */
class GitHubRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`GitHub answered ${status}`);
    this.status = status;
  }
}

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
      key = await options.accessKey();
    } catch (error) {
      if (error instanceof BridgeCredentialUnavailable) {
        throw new Error(`GitHub bridge credential unavailable: ${error.message}`);
      }
      throw new RepositoryAccessUnconfigured(
        options.refusedFix
          ? `${(error as Error).message}`
          : `${(error as Error).message} Set it with \`pnpm factory bridge-access\`.`,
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
    if (response.status === 401) {
      // The bridge does not know this reviewer: every task would be refused alike.
      throw new RepositoryAccessUnconfigured(
        options.refusedFix
          ? `GitHub bridge rejected the reviewer's credential (401${reason ? `: ${reason}` : ""}); ${options.refusedFix}`
          : "GitHub bridge rejected the reviewer access key (401): the bridge's REVIEWER_ACCESS_KEY and the reviewer's key differ; run `pnpm factory bridge-access` and store that key as the bridge's REVIEWER_ACCESS_KEY",
      );
    }
    if (response.status === 403 || response.status === 404) {
      // This task or its repository is refused (not enabled, App not installed or lacking Contents
      // read, not a task the bridge admitted): other tasks may still be served.
      throw new RepositoryAccessRefused(
        `GitHub bridge refused repository access (${response.status}${reason ? `: ${reason}` : ""})`,
      );
    }
    if (response.status === 500 && reason.startsWith("bridge misconfigured")) {
      // The bridge's own setup is broken (App key, REVIEWER_ACCESS_KEY): every task would fail alike.
      throw new RepositoryAccessUnconfigured(
        `GitHub bridge answered 500: ${reason}; fix the bridge's Vercel settings (see \`pnpm factory bridge-access\`)`,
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

  async function getJson<T>(schema: z.ZodType<T>, path: string, token: string, apiUrl: string) {
    const response = await send(`${apiUrl}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "access-guild-reviewer",
      },
      signal: options.signal,
    });
    if ([401, 403, 404, 410, 422].includes(response.status)) {
      throw new GitHubRefused(response.status);
    }
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return schema.parse(await response.json());
  }

  /** A read the grant must permit; refused or missing content is disclosed, not retried. */
  async function read<T>(
    permission: string,
    label: string,
    schema: z.ZodType<T>,
    path: string,
  ): Promise<T> {
    const current = latest ?? (await grant());
    if (!current.permissions[permission]) {
      throw new SourceUnavailable(
        `the GitHub App installation does not grant ${label} read, so it was not read`,
      );
    }
    try {
      return await getJson(schema, path, current.token, current.apiUrl ?? "https://api.github.com");
    } catch (error) {
      if (error instanceof GitHubRefused) {
        throw new SourceUnavailable(
          error.status === 404 || error.status === 410
            ? `GitHub has no such ${label.toLowerCase()} content in ${options.repository.fullName} (${error.status})`
            : `GitHub refused the read (${error.status})`,
        );
      }
      throw error;
    }
  }

  const repo = `/repos/${options.repository.fullName}`;
  const reader: GitHubReader = {
    repository: options.repository.fullName,
    async pullRequest(number) {
      const pull = await read(
        "pull_requests",
        "Pull requests",
        pullResponse,
        `${repo}/pulls/${number}`,
      );
      return {
        title: pull.title,
        body: (pull.body ?? "").slice(0, MAX_TEXT),
        updatedAt: pull.updated_at,
      };
    },
    async issue(number) {
      const issue = await read("issues", "Issues", issueResponse, `${repo}/issues/${number}`);
      const comments = await read(
        "issues",
        "Issues",
        commentsResponse,
        `${repo}/issues/${number}/comments?per_page=${MAX_COMMENTS}`,
      );
      return {
        title: issue.title,
        body: (issue.body ?? "").slice(0, MAX_TEXT),
        state: issue.state,
        updatedAt: issue.updated_at,
        comments: comments.map((comment) => ({
          author: comment.user?.login ?? "(deleted account)",
          body: (comment.body ?? "").slice(0, MAX_TEXT),
          createdAt: comment.created_at,
        })),
      };
    },
    async file(path, ref) {
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      const file = await read(
        "contents",
        "Contents",
        fileResponse,
        `${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
      );
      if (Array.isArray(file) || file.type !== "file") {
        throw new SourceUnavailable(`${path} at ${ref} is a directory, not a file`);
      }
      if (file.encoding !== "base64" || file.content === undefined) {
        throw new SourceUnavailable(`${path} at ${ref} is too large for GitHub's contents read`);
      }
      return { content: Buffer.from(file.content, "base64"), sha: file.sha };
    },
  };

  return {
    github: reader,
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
