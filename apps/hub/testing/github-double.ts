import { generateKeyPairSync, randomBytes, verify } from "node:crypto";

export interface PullRequestFixture {
  owner: string;
  repo: string;
  repositoryId: number;
  number: number;
  state?: "open" | "closed";
  draft?: boolean;
  headSha: string;
  headRef?: string;
  fork?: { fullName: string; id: number };
  baseSha: string;
  baseRef?: string;
  baseRepositoryId?: number;
  title?: string;
  body?: string | null;
  files?: PullRequestFile[];
  author?: PullRequestAuthor;
}

export interface PullRequestAuthor {
  login: string;
  role?: RepositoryRole;
}

export interface PullRequestFile {
  filename: string;
  status?: "added" | "modified" | "removed" | "renamed";
  patch?: string;
}

export interface StoredReview {
  id: number;
  user: { login: string; type: "Bot" | "User" };
  body: string;
  event: string;
  state: string;
  commitId: string;
  dismissal?: string;
  comments: {
    path: string;
    line: number;
    side: string;
    start_line?: number;
    start_side?: string;
    body: string;
  }[];
}

export type RepositoryRole = "admin" | "maintain" | "write" | "triage" | "read";

export const APP_SLUG = "access-guild-review";
export const DEFAULT_PULL_REQUEST_AUTHOR = "pr-author";
export const DEFAULT_PULL_REQUEST_TITLE = "Change the web app";
export const DEFAULT_PULL_REQUEST_BODY = "## Spec\n\nChange the web app.";
const DEFAULT_AUTHOR: PullRequestAuthor = { login: DEFAULT_PULL_REQUEST_AUTHOR, role: "write" };
export const GITHUB_DOUBLE_URL = "https://github.test";

export interface RecordedCall {
  method: string;
  path: string;
  query: string;
  body?: unknown;
}

export interface GitHubDouble {
  url: string;
  appId: string;
  privateKey: string;
  fetch: typeof fetch;
  calls: RecordedCall[];
  install(
    installationId: number,
    repositoryIds: number[],
    permissions?: Record<string, "read" | "write">,
  ): void;
  uninstall(installationId: number): void;
  addPullRequest(pr: PullRequestFixture): void;
  outage: number | null;
  stalled: boolean;
  rateLimited: boolean;
  fault: ((call: RecordedCall) => number | null) | null;
  afterPullRequestRead: ((reads: number) => void | Promise<void>) | null;
  mintedTokens: string[];
  reviews(repository: string, number: number): StoredReview[];
  reactions(repository: string, number: number): { content: string; login: string }[];
  reactionFault: number | null;
  issueComments(
    repository: string,
    number: number,
  ): { body: string; login: string; edits: number }[];
  addIssueComment(
    repository: string,
    number: number,
    comment: { body: string; login: string },
  ): number;
  grantRole(repository: string, login: string, role: RepositoryRole): void;
  commentReactions(repository: string, commentId: number): { content: string; login: string }[];
  issueCommentFault: number | null;
  dismissalFault: number | null;
  addReview(repository: string, number: number, review: Omit<StoredReview, "id">): void;
  updatePullRequest(repository: string, number: number, change: Partial<PullRequestFixture>): void;
  afterReviewCreated: ((review: StoredReview) => void) | null;
}

function commentableLines(files: PullRequestFile[], path: string): Set<number>[] {
  const patch = files.find((file) => file.filename === path)?.patch;
  if (!patch) return [];
  const hunks: Set<number>[] = [];
  let line = 0;
  for (const text of patch.split("\n")) {
    const header = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      line = Number(header[1]);
      hunks.push(new Set());
    } else if (hunks.length > 0 && !text.startsWith("-") && !text.startsWith("\\")) {
      hunks.at(-1)?.add(line++);
    }
  }
  return hunks;
}

function send(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  if (body === undefined) return new Response(null, { status, headers });
  return Response.json(body, { status, headers });
}

function never(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export function gitHubDouble(): GitHubDouble {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appId = "424242";
  const installations = new Map<number, Set<number>>();
  const installationPermissions = new Map<number, Record<string, "read" | "write">>();
  const pulls = new Map<string, PullRequestFixture>();
  const repositoryIds = new Map<string, number>();
  const tokens = new Map<
    string,
    { installationId: number; repositoryIds: Set<number>; permissions: Record<string, string> }
  >();
  const calls: RecordedCall[] = [];
  const mintedTokens: string[] = [];
  let pullRequestReads = 0;
  const reviews = new Map<string, StoredReview[]>();
  let nextReviewId = 9000;
  const reactions = new Map<string, { id: number; content: string; login: string }[]>();
  let nextReactionId = 500;
  type StoredComment = { id: number; body: string; login: string; edits: number };
  const issueComments = new Map<string, StoredComment[]>();
  let nextCommentId = 7000;
  const roles = new Map<string, RepositoryRole>();
  const commentReactions = new Map<string, { id: number; content: string; login: string }[]>();
  const listOf = <T>(store: Map<string, T[]>, repository: string, number: number): T[] => {
    const key = `${repository}#${number}`.toLowerCase();
    const found = store.get(key);
    if (found) return found;
    const made: T[] = [];
    store.set(key, made);
    return made;
  };
  const commentsOf = (repository: string, number: number) =>
    listOf(issueComments, repository, number);
  const reactionsOf = (repository: string, number: number) => listOf(reactions, repository, number);
  const reviewsOf = (repository: string, number: number) => listOf(reviews, repository, number);

  function appJwtValid(authorization: string | null): boolean {
    const token = authorization?.match(/^Bearer (.+)$/)?.[1];
    const [header, payload, signature] = token?.split(".") ?? [];
    if (!header || !payload || !signature) return false;
    const alg = JSON.parse(Buffer.from(header, "base64url").toString()).alg;
    const signed = verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const now = Math.floor(Date.now() / 1000);
    return (
      alg === "RS256" &&
      signed &&
      claims.iss === appId &&
      claims.iat <= now &&
      claims.exp > now &&
      claims.exp - claims.iat <= 600
    );
  }

  function grantOf(request: Request) {
    return tokens.get(request.headers.get("authorization")?.replace(/^(token|Bearer) /, "") ?? "");
  }

  function authorOf(pr: PullRequestFixture): PullRequestAuthor {
    return pr.author ?? DEFAULT_AUTHOR;
  }

  function userObject(login: string) {
    return { login, type: login.endsWith("[bot]") ? "Bot" : "User" };
  }

  function pullRequestObject(pr: PullRequestFixture) {
    const baseFullName = `${pr.owner}/${pr.repo}`;
    const headRepo = pr.fork
      ? { id: pr.fork.id, full_name: pr.fork.fullName, fork: true }
      : { id: pr.repositoryId, full_name: baseFullName, fork: false };
    return {
      number: pr.number,
      node_id: `PR_${pr.repositoryId}_${pr.number}`,
      html_url: `https://github.com/${baseFullName}/pull/${pr.number}`,
      state: pr.state ?? "open",
      draft: pr.draft ?? false,
      merged: false,
      title: pr.title ?? DEFAULT_PULL_REQUEST_TITLE,
      body: pr.body === undefined ? DEFAULT_PULL_REQUEST_BODY : pr.body,
      user: userObject(authorOf(pr).login),
      head: { sha: pr.headSha, ref: pr.headRef ?? "feature", repo: headRepo },
      base: {
        sha: pr.baseSha,
        ref: pr.baseRef ?? "main",
        repo: {
          id: pr.baseRepositoryId ?? pr.repositoryId,
          full_name: baseFullName,
          html_url: `https://github.com/${baseFullName}`,
          fork: false,
        },
      },
    };
  }

  async function handle(request: Request): Promise<Response> {
    const text = await request.text();
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const call: RecordedCall = {
      method,
      path,
      query: url.search.replace(/^\?/, ""),
      ...(body === undefined ? {} : { body }),
    };
    calls.push(call);
    if (double.stalled) return never(request.signal);
    const faulted = double.fault?.(call) ?? null;
    if (faulted !== null) return send(faulted, { message: "Service unavailable" });
    if (double.outage !== null) return send(double.outage, { message: "Service unavailable" });
    if (double.rateLimited) {
      return send(
        403,
        { message: "API rate limit exceeded" },
        { "x-ratelimit-remaining": "0", "retry-after": "60" },
      );
    }

    const tokenRoute = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (method === "POST" && tokenRoute) {
      if (!appJwtValid(request.headers.get("authorization"))) {
        return send(401, { message: "A JSON web token could not be decoded" });
      }
      const installationId = Number(tokenRoute[1]);
      const granted = installations.get(installationId);
      if (!granted) return send(404, { message: "Not Found" });
      const named = (body?.repositories as string[] | undefined)?.map(
        (name) =>
          [...repositoryIds].find(
            ([fullName, id]) => fullName.split("/")[1] === name.toLowerCase() && granted.has(id),
          )?.[1] ?? -1,
      );
      const requested: number[] = body?.repository_ids ?? named ?? [...granted];
      if (requested.some((id) => !granted.has(id))) {
        return send(422, { message: "There is at least one repository that does not exist" });
      }
      const accepted = installationPermissions.get(installationId) ?? {};
      const asked = (body?.permissions ?? {}) as Record<string, string>;
      if (
        Object.entries(asked).some(
          ([name, level]) => !accepted[name] || (level === "write" && accepted[name] !== "write"),
        )
      ) {
        return send(422, {
          message: "The permissions requested are not granted to this installation.",
        });
      }
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      tokens.set(token, {
        installationId,
        repositoryIds: new Set(requested),
        permissions: (body?.permissions as Record<string, string> | undefined) ?? accepted,
      });
      mintedTokens.push(token);
      return send(201, {
        token,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: body?.permissions ?? {},
        repository_selection: "selected",
      });
    }

    if (method === "GET" && path === "/app") {
      if (!appJwtValid(request.headers.get("authorization"))) {
        return send(401, { message: "A JSON web token could not be decoded" });
      }
      return send(200, { id: Number(appId), slug: APP_SLUG });
    }

    const pullPartRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/(files|reviews)(?:\/(\d+)(\/comments|\/dismissals)?)?$/,
    );
    if (pullPartRoute) {
      const [, owner = "", repo = "", number = "", part = "", reviewId, comments] = pullPartRoute;
      const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      if (!grant.permissions.pull_requests) {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      const pageOf = <T>(items: T[]) => items.slice((page - 1) * perPage, page * perPage);
      const stored = reviewsOf(`${owner}/${repo}`, pr.number);
      const view = (review: StoredReview) => ({
        id: review.id,
        user: review.user,
        body: review.body,
        state: review.state,
        commit_id: review.commitId,
        html_url: `https://github.com/${owner}/${repo}/pull/${pr.number}#pullrequestreview-${review.id}`,
      });
      if (method === "GET" && part === "files") {
        return send(
          200,
          pageOf(pr.files ?? []).map((file) => ({ status: "modified", ...file })),
        );
      }
      if (method === "PUT" && part === "reviews" && reviewId && comments === "/dismissals") {
        if (double.dismissalFault !== null) {
          return send(double.dismissalFault, {
            message: "Resource not accessible by integration",
          });
        }
        const review = stored.find((entry) => entry.id === Number(reviewId));
        if (!review) return send(404, { message: "Not Found" });
        if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") {
          return send(422, { message: "Can not dismiss a commented pull request review" });
        }
        review.state = "DISMISSED";
        review.dismissal = String(body?.message ?? "");
        return send(200, view(review));
      }
      if (method === "GET" && part === "reviews" && reviewId && comments) {
        const review = stored.find((entry) => entry.id === Number(reviewId));
        if (!review) return send(404, { message: "Not Found" });
        return send(
          200,
          review.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            start_line: comment.start_line ?? null,
            body: comment.body,
          })),
        );
      }
      if (method === "GET" && part === "reviews" && reviewId) {
        const review = stored.find((entry) => entry.id === Number(reviewId));
        return review ? send(200, view(review)) : send(404, { message: "Not Found" });
      }
      if (method === "GET" && part === "reviews") {
        return send(200, pageOf(stored).map(view));
      }
      if (method === "POST" && part === "reviews" && !reviewId) {
        if (grant.permissions.pull_requests !== "write") {
          return send(403, { message: "Resource not accessible by integration" });
        }
        const comments = (body?.comments ?? []) as StoredReview["comments"];
        for (const comment of comments) {
          const hunks = commentableLines(pr.files ?? [], comment.path);
          const start = comment.start_line ?? comment.line;
          const hunk = hunks.find((lines) => lines.has(comment.line));
          const fits =
            comment.side === "RIGHT" &&
            hunk !== undefined &&
            Array.from({ length: comment.line - start + 1 }, (_, n) => start + n).every((line) =>
              hunk.has(line),
            );
          if (!fits) {
            return send(422, {
              message: "Unprocessable Entity",
              errors: ["Pull request review thread line must be part of the diff"],
            });
          }
        }
        const review: StoredReview = {
          id: nextReviewId++,
          user: { login: `${APP_SLUG}[bot]`, type: "Bot" },
          body: String(body?.body ?? ""),
          event: String(body?.event ?? "PENDING"),
          state:
            body?.event === "COMMENT"
              ? "COMMENTED"
              : body?.event === "APPROVE"
                ? "APPROVED"
                : String(body?.event ?? "PENDING"),
          commitId: String(body?.commit_id ?? pr.headSha),
          comments,
        };
        stored.push(review);
        try {
          double.afterReviewCreated?.(review);
        } catch {
          throw new TypeError("fetch failed");
        }
        return send(200, view(review));
      }
    }

    const commentRoute =
      path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/) ??
      path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/(\d+)$/);
    if (commentRoute) {
      const [, owner = "", repo = "", id = ""] = commentRoute;
      const byComment = path.includes("/issues/comments/");
      const name = `${owner}/${repo}`;
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      const pr = byComment
        ? [...pulls.values()].find(
            (entry) =>
              `${entry.owner}/${entry.repo}`.toLowerCase() === name.toLowerCase() &&
              commentsOf(name, entry.number).some((comment) => comment.id === Number(id)),
          )
        : pulls.get(`${name}#${id}`.toLowerCase());
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      const listed = commentsOf(name, pr.number);
      const view = (comment: StoredComment) => ({
        id: comment.id,
        body: comment.body,
        html_url: `https://github.com/${name}/pull/${pr.number}#issuecomment-${comment.id}`,
        user: userObject(comment.login),
      });
      if (method === "GET" && !byComment) {
        const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
        const page = Number(url.searchParams.get("page") ?? 1);
        return send(200, listed.slice((page - 1) * perPage, page * perPage).map(view));
      }
      if (double.issueCommentFault !== null) {
        return send(double.issueCommentFault, {
          message: "Resource not accessible by integration",
        });
      }
      if (grant.permissions.pull_requests !== "write") {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const login = `${APP_SLUG}[bot]`;
      if (method === "POST" && !byComment) {
        const comment = { id: nextCommentId++, body: String(body?.body ?? ""), login, edits: 0 };
        listed.push(comment);
        return send(201, view(comment));
      }
      if (method === "PATCH" && byComment) {
        const comment = listed.find((entry) => entry.id === Number(id));
        if (!comment || comment.login !== login) return send(403, { message: "Forbidden" });
        comment.body = String(body?.body ?? "");
        comment.edits++;
        return send(200, view(comment));
      }
    }

    const commentReactionRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/(\d+)\/reactions$/,
    );
    if (method === "POST" && commentReactionRoute) {
      const [, owner = "", repo = "", id = ""] = commentReactionRoute;
      const name = `${owner}/${repo}`;
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      const pr = [...pulls.values()].find(
        (entry) =>
          `${entry.owner}/${entry.repo}`.toLowerCase() === name.toLowerCase() &&
          commentsOf(name, entry.number).some((comment) => comment.id === Number(id)),
      );
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      if (double.reactionFault !== null) {
        return send(double.reactionFault, { message: "Resource not accessible by integration" });
      }
      if (grant.permissions.pull_requests !== "write" && grant.permissions.issues !== "write") {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const listed = listOf(commentReactions, name, Number(id));
      const login = `${APP_SLUG}[bot]`;
      const content = String(body?.content ?? "");
      const existing = listed.find((r) => r.content === content && r.login === login);
      const reaction = existing ?? { id: nextReactionId++, content, login };
      if (!existing) listed.push(reaction);
      return send(existing ? 200 : 201, {
        id: reaction.id,
        content,
        user: { login, type: "Bot" },
      });
    }

    const permissionRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/,
    );
    if (method === "GET" && permissionRoute) {
      const [, owner = "", repo = "", login = ""] = permissionRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      if (repositoryId === undefined || !grant.repositoryIds.has(repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      if (!grant.permissions.metadata) {
        return send(403, { message: "Resource not accessible by integration" });
      }
      const role = roles.get(`${owner}/${repo}:${login}`.toLowerCase());
      if (role === undefined) return send(404, { message: "Not Found" });
      const permission = role === "maintain" ? "write" : role === "triage" ? "read" : role;
      return send(200, { permission, role_name: role, user: { login } });
    }

    const reactionRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/reactions(?:\/(\d+))?$/,
    );
    if (reactionRoute) {
      const [, owner = "", repo = "", number = "", reactionId] = reactionRoute;
      const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      if (double.reactionFault !== null) {
        return send(double.reactionFault, { message: "Resource not accessible by integration" });
      }
      const listed = reactionsOf(`${owner}/${repo}`, pr.number);
      const login = `${APP_SLUG}[bot]`;
      const view = (reaction: { id: number; content: string; login: string }) => ({
        id: reaction.id,
        content: reaction.content,
        user: { login: reaction.login, type: "Bot" },
      });
      if (method === "GET" && !reactionId) {
        const content = url.searchParams.get("content");
        return send(
          200,
          listed.filter((reaction) => !content || reaction.content === content).map(view),
        );
      }
      if (grant.permissions.pull_requests !== "write") {
        return send(403, { message: "Resource not accessible by integration" });
      }
      if (method === "POST" && !reactionId) {
        const content = String(body?.content ?? "");
        const existing = listed.find((r) => r.content === content && r.login === login);
        if (existing) return send(200, view(existing));
        const reaction = { id: nextReactionId++, content, login };
        listed.push(reaction);
        return send(201, view(reaction));
      }
      if (method === "DELETE" && reactionId) {
        const at = listed.findIndex((r) => r.id === Number(reactionId) && r.login === login);
        if (at < 0) return send(404, { message: "Not Found" });
        listed.splice(at, 1);
        return send(204);
      }
    }

    const pullRoute = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (method === "GET" && pullRoute) {
      const [, owner = "", repo = "", number = ""] = pullRoute;
      const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      const answer = pullRequestObject(pr);
      pullRequestReads += 1;
      await double.afterPullRequestRead?.(pullRequestReads);
      return send(200, answer);
    }

    const installationRoute = path.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/);
    if (method === "GET" && installationRoute) {
      if (!appJwtValid(request.headers.get("authorization"))) {
        return send(401, { message: "A JSON web token could not be decoded" });
      }
      const [, owner = "", repo = ""] = installationRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const installation = [...installations].find(([, granted]) =>
        granted.has(repositoryId ?? -1),
      );
      if (!installation) return send(404, { message: "Not Found" });
      return send(200, {
        id: installation[0],
        account: { login: owner },
        repository_selection: "selected",
        permissions: installationPermissions.get(installation[0]) ?? {},
      });
    }

    const repositoryRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)(\/commits\/([0-9a-f]+)|\/git\/blobs)?$/,
    );
    if (repositoryRoute) {
      const [, owner = "", repo = "", rest = "", sha = ""] = repositoryRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const grant = grantOf(request);
      if (!grant) return send(401, { message: "Bad credentials" });
      if (repositoryId === undefined || !grant.repositoryIds.has(repositoryId)) {
        return send(404, { message: "Not Found" });
      }
      if (rest === "/git/blobs" && method === "POST") {
        if (grant.permissions.contents !== "write") {
          return send(403, { message: "Resource not accessible by integration" });
        }
        return send(201, { sha: "0".repeat(40) });
      }
      if (method === "GET" && rest.startsWith("/commits/")) {
        if (!grant.permissions.contents) {
          return send(403, { message: "Resource not accessible by integration" });
        }
        const known = [...pulls.values()].some(
          (pr) => pr.repositoryId === repositoryId && (pr.headSha === sha || pr.baseSha === sha),
        );
        return known ? send(200, { sha }) : send(422, { message: "No commit found" });
      }
      if (method === "GET" && !rest) {
        return send(200, { id: repositoryId, full_name: `${owner}/${repo}` });
      }
    }

    return send(404, { message: "Not Found" });
  }

  const double: GitHubDouble = {
    url: GITHUB_DOUBLE_URL,
    appId,
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== GITHUB_DOUBLE_URL) {
        throw new TypeError(`the GitHub double does not serve ${request.url}`);
      }
      return handle(request);
    },
    calls,
    mintedTokens,
    outage: null,
    stalled: false,
    rateLimited: false,
    fault: null,
    afterPullRequestRead: null,
    afterReviewCreated: null,
    reviews: (repository, number) => [...reviewsOf(repository, number)],
    reactions: (repository, number) =>
      reactionsOf(repository, number).map(({ content, login }) => ({ content, login })),
    reactionFault: null,
    issueComments: (repository, number) =>
      commentsOf(repository, number).map(({ body, login, edits }) => ({ body, login, edits })),
    addIssueComment(repository, number, comment) {
      const id = nextCommentId++;
      commentsOf(repository, number).push({ ...comment, id, edits: 0 });
      return id;
    },
    grantRole(repository, login, role) {
      roles.set(`${repository}:${login}`.toLowerCase(), role);
    },
    commentReactions: (repository, commentId) =>
      listOf(commentReactions, repository, commentId).map(({ content, login }) => ({
        content,
        login,
      })),
    issueCommentFault: null,
    dismissalFault: null,
    addReview(repository, number, review) {
      reviewsOf(repository, number).push({ ...review, id: nextReviewId++ });
    },
    updatePullRequest(repository, number, change) {
      const key = `${repository}#${number}`.toLowerCase();
      const pr = pulls.get(key);
      if (pr) pulls.set(key, { ...pr, ...change });
    },
    install(installationId, ids, permissions) {
      installations.set(installationId, new Set(ids));
      installationPermissions.set(
        installationId,
        permissions ?? { metadata: "read", pull_requests: "read", issues: "read" },
      );
    },
    uninstall(installationId) {
      installations.delete(installationId);
    },
    addPullRequest(pr) {
      pulls.set(`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase(), pr);
      repositoryIds.set(`${pr.owner}/${pr.repo}`.toLowerCase(), pr.repositoryId);
      const { login, role } = authorOf(pr);
      if (role !== undefined) double.grantRole(`${pr.owner}/${pr.repo}`, login, role);
    },
  };
  return double;
}
