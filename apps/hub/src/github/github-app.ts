import { z } from "zod";

const API_VERSION = "2026-03-10";
const PER_PAGE = 100;
const MAX_REVIEW_PAGES = 10;

export class GitHubAccessDenied extends Error {}
export class GitHubAppRejected extends Error {}
export class GitHubUnavailable extends Error {}

export type AppJwtSigner = () => string;

export interface GitHubAppOptions {
  apiUrl: string;
  appJwt: AppJwtSigner;
  signal: AbortSignal;
  fetch: typeof fetch;
}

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

export interface PullRequestReview {
  id: number;
  commitId: string;
  state: string;
  author: { login: string; type: string } | null;
}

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

const reviewResponse = z.object({
  id: z.number().int().positive(),
  commit_id: z.string().nullable().optional(),
  state: z.string(),
  user: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
});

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
    const method = init.method ?? "GET";
    let response: Response;
    try {
      response = await this.#options.fetch(`${this.#options.apiUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "access-guild-hub",
          "x-github-api-version": API_VERSION,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: this.#options.signal,
      });
    } catch (error) {
      throw new GitHubUnavailable(
        `GitHub did not answer ${method} ${path.replace(/\/\d+\//, "/…/")}: ${error instanceof Error ? error.name : "error"}`,
      );
    }
    if (response.status === 401) {
      throw new GitHubAppRejected("GitHub rejected the App credentials.");
    }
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

  async installationToken(
    installationId: number,
    repositoryId: number,
    permissions: Record<string, "read" | "write"> = { pull_requests: "read" },
  ): Promise<string> {
    const { token } = await this.#request(
      z.object({ token: z.string().min(1) }),
      `/app/installations/${installationId}/access_tokens`,
      this.#options.appJwt(),
      { method: "POST", body: { repository_ids: [repositoryId], permissions } },
    );
    return token;
  }

  async repositoryInstallationGrant(
    repositoryFullName: string,
  ): Promise<{ id: number; permissions: Record<string, string> }> {
    const { id, permissions } = await this.#request(
      z.object({
        id: z.number().int().positive(),
        permissions: z.record(z.string(), z.string()).optional(),
      }),
      `/repos/${repositoryFullName}/installation`,
      this.#options.appJwt(),
    );
    return { id, permissions: permissions ?? {} };
  }

  async readToken(
    installationId: number,
    repositoryId: number,
    permissions: Record<string, "read">,
  ): Promise<{ token: string; expiresAt: string }> {
    const { token, expires_at } = await this.#request(
      z.object({ token: z.string().min(1), expires_at: z.string() }),
      `/app/installations/${installationId}/access_tokens`,
      this.#options.appJwt(),
      { method: "POST", body: { repository_ids: [repositoryId], permissions } },
    );
    return { token, expiresAt: expires_at };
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

  async botLogin(): Promise<string> {
    const { slug } = await this.#request(
      z.object({ slug: z.string().min(1) }),
      "/app",
      this.#options.appJwt(),
    );
    return `${slug}[bot]`;
  }

  async pullRequestReviews(
    token: string,
    repositoryFullName: string,
    number: number,
  ): Promise<PullRequestReview[]> {
    const reviews: PullRequestReview[] = [];
    for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
      const listed = await this.#request(
        z.array(reviewResponse),
        `/repos/${repositoryFullName}/pulls/${number}/reviews?per_page=${PER_PAGE}&page=${page}`,
        token,
      );
      reviews.push(
        ...listed.map((review) => ({
          id: review.id,
          commitId: review.commit_id ?? "",
          state: review.state,
          author: review.user ?? null,
        })),
      );
      if (listed.length < PER_PAGE) break;
    }
    return reviews;
  }

  async dismissReview(
    token: string,
    repositoryFullName: string,
    number: number,
    id: number,
    message: string,
  ): Promise<void> {
    await this.#request(
      z.unknown(),
      `/repos/${repositoryFullName}/pulls/${number}/reviews/${id}/dismissals`,
      token,
      { method: "PUT", body: { message, event: "DISMISS" } },
    );
  }
}
