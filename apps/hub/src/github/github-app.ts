import { z } from "zod";

const API_VERSION = "2026-03-10";
const PER_PAGE = 100;
const MAX_REVIEW_PAGES = 10;
const MAX_FILE_PAGES = 30;

export class GitHubAccessDenied extends Error {}
export class GitHubAppRejected extends Error {}
export class GitHubUnavailable extends Error {}
export class GitHubReviewRefused extends Error {}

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
  title: string;
  body: string | null;
  author: string;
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
  url: string;
  commitId: string;
  state: string;
  body: string;
  author: { login: string; type: string } | null;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  patch?: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}

export type ReviewEvent = "APPROVE" | "COMMENT";

export type ReactionContent = "eyes" | "+1" | "-1" | "confused";

export interface IssueComment {
  id: number;
  url: string;
}

const pullRequestResponse = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  title: z.string(),
  body: z.string().nullable().optional(),
  user: z.object({ login: z.string() }),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
    repo: z.object({ id: z.number().int(), full_name: z.string() }).nullable(),
  }),
  base: z.object({ sha: z.string(), ref: z.string(), repo: z.object({ id: z.number().int() }) }),
});

const user = z.object({ login: z.string(), type: z.string() }).nullable().optional();

const reviewResponse = z.object({
  id: z.number().int().positive(),
  html_url: z.string(),
  commit_id: z.string().nullable().optional(),
  state: z.string(),
  body: z.string().nullable().optional(),
  user,
});

const toReview = (review: z.infer<typeof reviewResponse>): PullRequestReview => ({
  id: review.id,
  url: review.html_url,
  commitId: review.commit_id ?? "",
  state: review.state,
  body: review.body ?? "",
  author: review.user ?? null,
});

const issueCommentResponse = z.object({
  id: z.number().int().positive(),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  user,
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
    init: { method?: string; body?: unknown; unprocessable?: () => Error; notFound?: T } = {},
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
    if (response.status === 422 && init.unprocessable) throw init.unprocessable();
    if (response.status === 404 && init.notFound !== undefined) return init.notFound;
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
      title: pr.title,
      body: pr.body ?? null,
      author: pr.user.login,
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
      reviews.push(...listed.map(toReview));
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

  async pullRequestFiles(
    token: string,
    repositoryFullName: string,
    number: number,
  ): Promise<{ files: PullRequestFile[]; truncated: boolean }> {
    const files: PullRequestFile[] = [];
    const page = z.array(
      z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() }),
    );
    for (let n = 1; n <= MAX_FILE_PAGES; n++) {
      const listed = await this.#request(
        page,
        `/repos/${repositoryFullName}/pulls/${number}/files?per_page=${PER_PAGE}&page=${n}`,
        token,
      );
      files.push(
        ...listed.map((file) => ({
          filename: file.filename,
          status: file.status,
          ...(file.patch === undefined ? {} : { patch: file.patch }),
        })),
      );
      if (listed.length < PER_PAGE) return { files, truncated: false };
    }
    return { files, truncated: true };
  }

  async pullRequestReview(
    token: string,
    repositoryFullName: string,
    number: number,
    id: number,
  ): Promise<PullRequestReview> {
    return toReview(
      await this.#request(
        reviewResponse,
        `/repos/${repositoryFullName}/pulls/${number}/reviews/${id}`,
        token,
      ),
    );
  }

  async createReview(
    token: string,
    repositoryFullName: string,
    number: number,
    review: {
      event: ReviewEvent;
      commitId: string;
      body: string;
      comments: readonly ReviewComment[];
    },
  ): Promise<PullRequestReview> {
    return toReview(
      await this.#request(
        reviewResponse,
        `/repos/${repositoryFullName}/pulls/${number}/reviews`,
        token,
        {
          method: "POST",
          body: {
            commit_id: review.commitId,
            event: review.event,
            body: review.body,
            comments: review.comments.map((comment) => ({
              path: comment.path,
              line: comment.line,
              side: "RIGHT",
              ...(comment.startLine === undefined
                ? {}
                : { start_line: comment.startLine, start_side: "RIGHT" }),
              body: comment.body,
            })),
          },
          unprocessable: () => new GitHubReviewRefused("GitHub answered 422"),
        },
      ),
    );
  }

  async repositoryPermission(
    token: string,
    repositoryFullName: string,
    login: string,
  ): Promise<string> {
    const { permission } = await this.#request(
      z.object({ permission: z.string() }),
      `/repos/${repositoryFullName}/collaborators/${encodeURIComponent(login)}/permission`,
      token,
      { notFound: { permission: "none" } },
    );
    return permission;
  }

  async addIssueCommentReaction(
    token: string,
    repositoryFullName: string,
    commentId: number,
    content: ReactionContent,
  ): Promise<void> {
    await this.#request(
      z.unknown(),
      `/repos/${repositoryFullName}/issues/comments/${commentId}/reactions`,
      token,
      { method: "POST", body: { content } },
    );
  }

  async ownPullRequestReactions(
    token: string,
    repositoryFullName: string,
    number: number,
    content: ReactionContent,
    login: string,
  ): Promise<number[]> {
    const listed = await this.#request(
      z.array(z.object({ id: z.number().int().positive(), user })),
      `/repos/${repositoryFullName}/issues/${number}/reactions?content=${encodeURIComponent(content)}&per_page=${PER_PAGE}`,
      token,
    );
    return listed.filter((reaction) => reaction.user?.login === login).map(({ id }) => id);
  }

  async addPullRequestReaction(
    token: string,
    repositoryFullName: string,
    number: number,
    content: ReactionContent,
  ): Promise<void> {
    await this.#request(
      z.unknown(),
      `/repos/${repositoryFullName}/issues/${number}/reactions`,
      token,
      {
        method: "POST",
        body: { content },
      },
    );
  }

  async deletePullRequestReaction(
    token: string,
    repositoryFullName: string,
    number: number,
    id: number,
  ): Promise<void> {
    await this.#request(
      z.unknown(),
      `/repos/${repositoryFullName}/issues/${number}/reactions/${id}`,
      token,
      { method: "DELETE" },
    );
  }

  async findOwnIssueComment(
    token: string,
    repositoryFullName: string,
    number: number,
    login: string,
    marker: string,
  ): Promise<IssueComment | undefined> {
    for (let n = 1; n <= MAX_REVIEW_PAGES; n++) {
      const listed = await this.#request(
        z.array(issueCommentResponse),
        `/repos/${repositoryFullName}/issues/${number}/comments?per_page=${PER_PAGE}&page=${n}`,
        token,
      );
      const own = listed.find(
        (comment) => comment.user?.login === login && (comment.body ?? "").includes(marker),
      );
      if (own) return { id: own.id, url: own.html_url };
      if (listed.length < PER_PAGE) return undefined;
    }
    return undefined;
  }

  async createIssueComment(
    token: string,
    repositoryFullName: string,
    number: number,
    body: string,
  ): Promise<IssueComment> {
    const made = await this.#request(
      issueCommentResponse,
      `/repos/${repositoryFullName}/issues/${number}/comments`,
      token,
      { method: "POST", body: { body } },
    );
    return { id: made.id, url: made.html_url };
  }

  async updateIssueComment(
    token: string,
    repositoryFullName: string,
    id: number,
    body: string,
  ): Promise<IssueComment> {
    const updated = await this.#request(
      issueCommentResponse,
      `/repos/${repositoryFullName}/issues/comments/${id}`,
      token,
      { method: "PATCH", body: { body } },
    );
    return { id: updated.id, url: updated.html_url };
  }
}
