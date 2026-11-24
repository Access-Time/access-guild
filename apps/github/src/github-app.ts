import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";

const API_VERSION = "2026-03-10";

/** The installation cannot reach the repository or PR: not selected, uninstalled or too few permissions. */
export class GitHubAccessDenied extends Error {}
/** GitHub rejected the App's own credentials: a deployment configuration problem. */
export class GitHubAppRejected extends Error {}
/** GitHub did not answer usefully in time; the delivery can be retried. */
export class GitHubUnavailable extends Error {}

export interface GitHubAppOptions {
  apiUrl: string;
  appId: string;
  privateKey: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
}

/** Current PR state as GitHub reports it, trimmed to what admission decides on. */
export interface PullRequestState {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  body: string | null;
  head: {
    sha: string;
    ref: string;
    repositoryFullName: string | null;
    repositoryId: number | null;
  };
  base: { sha: string; ref: string; repositoryId: number };
}

/** Fields of GitHub's pull request object admission reads; a deleted head repository is null. */
const pullRequestResponse = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  body: z.string().nullable().optional(),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
    repo: z.object({ id: z.number().int(), full_name: z.string() }).nullable(),
  }),
  base: z.object({ sha: z.string(), ref: z.string(), repo: z.object({ id: z.number().int() }) }),
});

/** An open PR as GitHub lists it, trimmed to what reconciliation decides whether to admit. */
export interface OpenPullRequest {
  number: number;
  draft: boolean;
  headSha: string;
  /** The base repository, as admission's policy and installation checks take it. */
  repository: { id: number; full_name: string; html_url: string };
}

const openPullRequestsResponse = z.array(
  z.object({
    number: z.number().int().positive(),
    draft: z.boolean().optional(),
    head: z.object({ sha: z.string() }),
    base: z.object({
      repo: z.object({
        id: z.number().int().positive(),
        full_name: z.string(),
        html_url: z.string(),
      }),
    }),
  }),
);

const PER_PAGE = 100;

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** App JWT per GitHub's rules: RS256, issued 60 s in the past for clock drift, under 10 min. */
function appJwt(appId: string, privateKey: string, now = Math.floor(Date.now() / 1000)): string {
  const unsigned = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat: now - 60, exp: now + 540, iss: appId })}`;
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(privateKey);
  } catch {
    throw new GitHubAppRejected("GITHUB_APP_PRIVATE_KEY is not a usable PEM private key.");
  }
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
}

/** Scoped GitHub App access: one repository, read-only, per admission. */
export class GitHubApp {
  readonly #options: GitHubAppOptions;

  constructor(options: GitHubAppOptions) {
    this.#options = options;
  }

  async #request<T>(
    schema: z.ZodType<T>,
    path: string,
    token: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    let response: Response;
    try {
      response = await (this.#options.fetch ?? fetch)(`${this.#options.apiUrl}${path}`, {
        method: init.method ?? "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "access-guild-github-bridge",
          "x-github-api-version": API_VERSION,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: this.#options.signal,
      });
    } catch (error) {
      throw new GitHubUnavailable(
        `GitHub did not answer ${init.method ?? "GET"} ${path.replace(/\/\d+\//, "/…/")}: ${error instanceof Error ? error.name : "error"}`,
      );
    }
    if (response.status === 401)
      throw new GitHubAppRejected("GitHub rejected the App credentials.");
    // GitHub signals rate limits with 403 or 429 plus these headers; those are retryable.
    const limited =
      (response.status === 403 || response.status === 429) &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after"));
    if (limited) throw new GitHubUnavailable(`GitHub rate-limited the App (${response.status})`);
    if ([403, 404, 422].includes(response.status)) {
      throw new GitHubAccessDenied(`GitHub answered ${response.status}`);
    }
    if (!response.ok) throw new GitHubUnavailable(`GitHub answered ${response.status}`);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new GitHubUnavailable("GitHub sent an unexpected response.");
    return parsed.data;
  }

  /**
   * An installation token limited to one repository, by id or by `owner/name`, with read access
   * to pull requests. GitHub refuses repositories the installation was not granted, which is the
   * installation check.
   */
  async installationToken(
    installationId: number,
    repository: number | string,
    permissions: Record<string, "read"> = { pull_requests: "read" },
  ): Promise<string> {
    const { appId, privateKey } = this.#options;
    const scope =
      typeof repository === "number"
        ? { repository_ids: [repository] }
        : { repositories: [repository.split("/")[1]] };
    const { token } = await this.#request(
      z.object({ token: z.string().min(1) }),
      `/app/installations/${installationId}/access_tokens`,
      appJwt(appId, privateKey),
      { method: "POST", body: { ...scope, permissions } },
    );
    return token;
  }

  /**
   * The installation of this App that can reach the repository. GitHub answers 404 when the App
   * is not installed there, was uninstalled, or the repository is not selected.
   */
  async repositoryInstallation(repositoryFullName: string): Promise<number> {
    return (await this.repositoryInstallationGrant(repositoryFullName)).id;
  }

  /** The installation that reaches the repository, with the App permissions it accepted. */
  async repositoryInstallationGrant(
    repositoryFullName: string,
  ): Promise<{ id: number; permissions: Record<string, string> }> {
    const { appId, privateKey } = this.#options;
    const { id, permissions } = await this.#request(
      z.object({
        id: z.number().int().positive(),
        permissions: z.record(z.string(), z.string()).optional(),
      }),
      `/repos/${repositoryFullName}/installation`,
      appJwt(appId, privateKey),
    );
    return { id, permissions: permissions ?? {} };
  }

  /**
   * A read-only installation token for one repository id, with its expiry. Never logged or
   * stored by the bridge: it is handed to the caller that asked for it and nowhere else.
   */
  async readToken(
    installationId: number,
    repositoryId: number,
    permissions: Record<string, "read">,
  ): Promise<{ token: string; expiresAt: string }> {
    const { appId, privateKey } = this.#options;
    const { token, expires_at } = await this.#request(
      z.object({ token: z.string().min(1), expires_at: z.string() }),
      `/app/installations/${installationId}/access_tokens`,
      appJwt(appId, privateKey),
      { method: "POST", body: { repository_ids: [repositoryId], permissions } },
    );
    return { token, expiresAt: expires_at };
  }

  /**
   * The repository's open PRs, oldest first, reading at most `maxPages` pages of 100.
   * `truncated` says more were left unread.
   */
  async openPullRequests(
    token: string,
    repositoryFullName: string,
    maxPages: number,
  ): Promise<{ pulls: OpenPullRequest[]; truncated: boolean }> {
    const pulls: OpenPullRequest[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const listed = await this.#request(
        openPullRequestsResponse,
        `/repos/${repositoryFullName}/pulls?state=open&sort=created&direction=asc&per_page=${PER_PAGE}&page=${page}`,
        token,
      );
      pulls.push(
        ...listed.map((pr) => ({
          number: pr.number,
          draft: pr.draft === true,
          headSha: pr.head.sha,
          repository: pr.base.repo,
        })),
      );
      if (listed.length < PER_PAGE) return { pulls, truncated: false };
    }
    return { pulls, truncated: true };
  }

  /**
   * The account's role on the repository as GitHub reports it now (`admin`, `maintain`, `write`,
   * `triage`, `read`, a custom role name or `none`), with its legacy base permission, where
   * maintain counts as write and custom roles as their base. Needs Metadata read. An account
   * GitHub does not know has no role.
   */
  async repositoryRole(
    token: string,
    repositoryFullName: string,
    login: string,
  ): Promise<{ permission: string; role: string }> {
    try {
      const answer = await this.#request(
        z.object({ permission: z.string(), role_name: z.string() }),
        `/repos/${repositoryFullName}/collaborators/${encodeURIComponent(login)}/permission`,
        token,
      );
      return { permission: answer.permission, role: answer.role_name };
    } catch (error) {
      if (error instanceof GitHubAccessDenied) return { permission: "none", role: "none" };
      throw error;
    }
  }

  async pullRequest(
    token: string,
    repositoryFullName: string,
    number: number,
  ): Promise<PullRequestState> {
    const pr = await this.#request(
      pullRequestResponse,
      `/repos/${repositoryFullName}/pulls/${number}`,
      token,
    );
    return {
      number: pr.number,
      url: pr.html_url,
      state: pr.state,
      draft: pr.draft === true,
      body: pr.body ?? null,
      head: {
        sha: pr.head.sha,
        ref: pr.head.ref,
        repositoryFullName: pr.head.repo?.full_name ?? null,
        repositoryId: pr.head.repo?.id ?? null,
      },
      base: { sha: pr.base.sha, ref: pr.base.ref, repositoryId: pr.base.repo.id },
    };
  }
}
