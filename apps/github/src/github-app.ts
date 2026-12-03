import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";

const API_VERSION = "2026-03-10";

/** The installation cannot reach the repository or PR: not selected, uninstalled or too few permissions. */
export class GitHubAccessDenied extends Error {}
/** GitHub rejected the App's own credentials: a deployment configuration problem. */
export class GitHubAppRejected extends Error {}
/** GitHub did not answer usefully in time; the delivery can be retried. */
export class GitHubUnavailable extends Error {}
/** GitHub refused a review as unprocessable (422), such as a comment off the diff. Nothing was made. */
export class GitHubReviewRefused extends Error {}

/** A changed file of a PR as GitHub lists it; `patch` is absent for binary or oversized diffs. */
export interface PullRequestFile {
  filename: string;
  status: string;
  patch?: string;
}

/** A submitted PR review as GitHub reports it. */
/** A PR comment (an issue comment) as GitHub identifies it. */
export interface IssueComment {
  id: number;
  url: string;
}

const issueCommentResponse = z.object({
  id: z.number().int().positive(),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  user: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
});

/** The review kinds the bridge submits: an approval for a PASS, a comment otherwise. */
export type ReviewEvent = "APPROVE" | "COMMENT";

/** The PR reactions the bridge uses: 👀 while reviewing, then the verdict's. */
export type ReactionContent = "eyes" | "+1" | "-1" | "confused";

export interface PullRequestReview {
  id: number;
  url: string;
  commitId: string;
  state: string;
  body: string;
  author: { login: string; type: string } | null;
}

/** An inline review comment: a line, or a range ending at `line`, on the PR head's side. */
export interface ReviewComment {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}

const reviewResponse = z.object({
  id: z.number().int().positive(),
  html_url: z.string(),
  commit_id: z.string().nullable().optional(),
  state: z.string(),
  body: z.string().nullable().optional(),
  user: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
});

const toReview = (review: z.infer<typeof reviewResponse>): PullRequestReview => ({
  id: review.id,
  url: review.html_url,
  commitId: review.commit_id ?? "",
  state: review.state,
  body: review.body ?? "",
  author: review.user ?? null,
});

/** GitHub lists at most 3000 files of a PR, 100 a page. */
const MAX_FILE_PAGES = 30;
/** Reviews of a PR read when looking for a publication's own, 100 a page. */
const MAX_REVIEW_PAGES = 10;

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

/** A repository an installation reaches, as `owner/*` expansion takes it. */
export interface InstallationRepository {
  id: number;
  fullName: string;
  archived: boolean;
}

const installationRepositoriesResponse = z.object({
  repositories: z.array(
    z.object({
      id: z.number().int().positive(),
      full_name: z.string(),
      archived: z.boolean().optional(),
    }),
  ),
});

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
    init: { method?: string; body?: unknown; unprocessable?: (status: number) => Error } = {},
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
    if (response.status === 422 && init.unprocessable) throw init.unprocessable(response.status);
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
    permissions: Record<string, "read" | "write"> = { pull_requests: "read" },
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
   * The installation of this App on an account (organization or user), for an `owner/*` policy
   * entry. GitHub answers 404 when the App is not installed there.
   */
  async ownerInstallation(owner: string): Promise<number> {
    const { appId, privateKey } = this.#options;
    const installation = z.object({ id: z.number().int().positive() });
    try {
      return (
        await this.#request(installation, `/orgs/${owner}/installation`, appJwt(appId, privateKey))
      ).id;
    } catch (error) {
      // A personal account is not an organization: GitHub keeps its installation under /users.
      if (!(error instanceof GitHubAccessDenied)) throw error;
      return (
        await this.#request(installation, `/users/${owner}/installation`, appJwt(appId, privateKey))
      ).id;
    }
  }

  /**
   * An installation token for every repository the installation reaches, with only the given
   * read permissions. Used to expand an `owner/*` policy entry, whose installation is the set.
   */
  async installationReadToken(
    installationId: number,
    permissions: Record<string, "read">,
  ): Promise<string> {
    const { appId, privateKey } = this.#options;
    const { token } = await this.#request(
      z.object({ token: z.string().min(1) }),
      `/app/installations/${installationId}/access_tokens`,
      appJwt(appId, privateKey),
      { method: "POST", body: { permissions } },
    );
    return token;
  }

  /**
   * The repositories an installation token reaches, reading at most `maxPages` pages of 100.
   * `truncated` says more were left unread.
   */
  async installationRepositories(
    token: string,
    maxPages: number,
  ): Promise<{ repositories: InstallationRepository[]; truncated: boolean }> {
    const repositories: InstallationRepository[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const listed = await this.#request(
        installationRepositoriesResponse,
        `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
        token,
      );
      repositories.push(
        ...listed.repositories.map((repository) => ({
          id: repository.id,
          fullName: repository.full_name,
          archived: repository.archived === true,
        })),
      );
      if (listed.repositories.length < PER_PAGE) return { repositories, truncated: false };
    }
    return { repositories, truncated: true };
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

  /** The App's own login on GitHub, `<slug>[bot]`, which the reviews it creates are by. */
  async botLogin(): Promise<string> {
    const { appId, privateKey } = this.#options;
    const { slug } = await this.#request(
      z.object({ slug: z.string().min(1) }),
      "/app",
      appJwt(appId, privateKey),
    );
    return `${slug}[bot]`;
  }

  /**
   * The PR's changed files with their patches, as GitHub places review comments against them.
   * `truncated` says GitHub's 3000-file listing limit left some unread.
   */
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

  /** The PR's submitted reviews, oldest first, reading at most 1000. */
  async pullRequestReviews(
    token: string,
    repositoryFullName: string,
    number: number,
  ): Promise<PullRequestReview[]> {
    const reviews: PullRequestReview[] = [];
    for (let n = 1; n <= MAX_REVIEW_PAGES; n++) {
      const listed = await this.#request(
        z.array(reviewResponse),
        `/repos/${repositoryFullName}/pulls/${number}/reviews?per_page=${PER_PAGE}&page=${n}`,
        token,
      );
      reviews.push(...listed.map(toReview));
      if (listed.length < PER_PAGE) break;
    }
    return reviews;
  }

  /** One review of the PR as GitHub reports it now. */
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

  /**
   * Submits a review on one commit of the PR: an approval or a comment, never a change request.
   * A 422 (such as a comment off the diff) throws `GitHubReviewRefused`: nothing was made.
   */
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
          unprocessable: (status) => new GitHubReviewRefused(`GitHub answered ${status}`),
        },
      ),
    );
  }

  /** Dismisses one approval on a PR, with the reason people see on it. */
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

  /** The App's own reactions of one kind on a PR (as an issue), at most the first 100. */
  async ownPullRequestReactions(
    token: string,
    repositoryFullName: string,
    number: number,
    content: ReactionContent,
    login: string,
  ): Promise<number[]> {
    const listed = await this.#request(
      z.array(z.object({ id: z.number().int().positive(), user: reviewResponse.shape.user })),
      `/repos/${repositoryFullName}/issues/${number}/reactions?content=${encodeURIComponent(content)}&per_page=100`,
      token,
    );
    return listed.filter((reaction) => reaction.user?.login === login).map(({ id }) => id);
  }

  /** Adds a reaction to a PR (as an issue). GitHub answers 200 when the App already added it. */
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

  /** Removes one reaction from a PR (as an issue). */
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

  /** The App's own comment on a PR (as an issue) whose body contains `marker`, if it has one. */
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

  /** Posts a comment on a PR (as an issue). */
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

  /** Replaces the body of one comment the App made. */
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
