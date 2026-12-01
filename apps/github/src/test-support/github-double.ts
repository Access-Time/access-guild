import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A deterministic stand-in for the GitHub REST API at its HTTP boundary. It checks App JWTs
 * with the App's public key, mints installation tokens only for repositories an installation
 * was granted, and serves pull requests only to tokens scoped to their repository.
 */
export interface PullRequestFixture {
  owner: string;
  repo: string;
  repositoryId: number;
  number: number;
  state?: "open" | "closed";
  draft?: boolean;
  headSha: string;
  headRef?: string;
  /** Contributor fork; omit for a same-repository branch. */
  fork?: { fullName: string; id: number };
  baseSha: string;
  baseRef?: string;
  body?: string | null;
  /** The PR's changed files as GitHub lists them, with their unified-diff `patch`. */
  files?: PullRequestFile[];
}

export interface PullRequestFile {
  filename: string;
  status?: "added" | "modified" | "removed" | "renamed";
  /** Absent for binary files and diffs GitHub does not show. */
  patch?: string;
}

/** A pull request review as the double keeps it: what GitHub would show on the PR. */
export interface StoredReview {
  id: number;
  user: { login: string; type: "Bot" | "User" };
  body: string;
  event: string;
  state: string;
  commitId: string;
  comments: {
    path: string;
    line: number;
    side: string;
    start_line?: number;
    start_side?: string;
    body: string;
  }[];
}

/** The App's slug; reviews it creates are by `<slug>[bot]`. */
export const APP_SLUG = "access-guild-review";

export interface RecordedCall {
  method: string;
  path: string;
  /** Query string without `?`, empty when there is none. */
  query: string;
  body?: unknown;
}

export interface GitHubDouble {
  url: string;
  appId: string;
  privateKey: string;
  calls: RecordedCall[];
  /**
   * Grants an installation access to repositories, as selecting them in the App's settings does,
   * with the App permissions the installation accepted (by default what admission needs).
   */
  install(
    installationId: number,
    repositoryIds: number[],
    permissions?: Record<string, "read" | "write">,
  ): void;
  /** Removes an installation, as uninstalling the App or revoking it does. */
  uninstall(installationId: number): void;
  addPullRequest(pr: PullRequestFixture): void;
  /** Lowercase logins of personal accounts; every other owner is an organization. */
  personalAccounts: Set<string>;
  /** A repository known to GitHub, with or without PRs, as an installation can list it. */
  addRepository(fullName: string, repositoryId: number, options?: { archived?: boolean }): void;
  /** Every request answers this status until cleared, as during a GitHub outage. */
  outage: number | null;
  /** Every request answers GitHub's rate-limit 403 until cleared. */
  rateLimited: boolean;
  /**
   * Answers a request with the returned status instead of serving it, as a partial outage
   * does; `null` serves it. Consulted before `outage`.
   */
  fault: ((call: RecordedCall) => number | null) | null;
  /**
   * Runs once each pull request read has its answer, before sending it, with how many reads
   * there have been. A test moves the PR on here, as a push landing mid-delivery does, and can
   * hold the answer back until other deliveries finish.
   */
  afterPullRequestRead: ((reads: number) => void | Promise<void>) | null;
  /** Tokens the double minted, so tests can prove none leaked. */
  mintedTokens: string[];
  /** The reviews on a PR, oldest first. */
  reviews(repository: string, number: number): StoredReview[];
  /** A review someone else wrote, as a person posting on the PR would. */
  addReview(repository: string, number: number, review: Omit<StoredReview, "id">): void;
  /** Changes a PR, as a push or a close does. */
  updatePullRequest(repository: string, number: number, change: Partial<PullRequestFixture>): void;
  /**
   * Runs once a review was created, before answering. Throwing here drops the answer, as a
   * connection lost after GitHub accepted the review does.
   */
  afterReviewCreated: ((review: StoredReview) => void) | null;
  close(): Promise<void>;
}

/** The head-side lines each hunk of a file's patch shows, one set per hunk. */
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

export async function startGitHubDouble(): Promise<GitHubDouble> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appId = "424242";
  const installations = new Map<number, Set<number>>();
  const installationPermissions = new Map<number, Record<string, "read" | "write">>();
  const pulls = new Map<string, PullRequestFixture>();
  const repositoryIds = new Map<string, number>();
  const archived = new Set<number>();
  /** The account an installation is on: the owner of a repository it was granted. */
  const installationOwner = (granted: Set<number>) =>
    [...repositoryIds].find(([, id]) => granted.has(id))?.[0].split("/")[0];
  const tokens = new Map<
    string,
    { installationId: number; repositoryIds: Set<number>; permissions: Record<string, string> }
  >();
  const calls: RecordedCall[] = [];
  const mintedTokens: string[] = [];
  let pullRequestReads = 0;
  const reviews = new Map<string, StoredReview[]>();
  let nextReviewId = 9000;
  const reviewsOf = (repository: string, number: number) => {
    const key = `${repository}#${number}`.toLowerCase();
    if (!reviews.has(key)) reviews.set(key, []);
    return reviews.get(key) as StoredReview[];
  };

  const double: GitHubDouble = {
    url: "",
    appId,
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    calls,
    mintedTokens,
    outage: null,
    rateLimited: false,
    fault: null,
    afterPullRequestRead: null,
    afterReviewCreated: null,
    reviews: (repository, number) => [...reviewsOf(repository, number)],
    addReview(repository, number, review) {
      reviewsOf(repository, number).push({ ...review, id: nextReviewId++ });
    },
    updatePullRequest(repository, number, change) {
      const key = `${repository}#${number}`.toLowerCase();
      const pr = pulls.get(key);
      if (pr) pulls.set(key, { ...pr, ...change });
    },
    install(installationId, repositoryIds, permissions) {
      installations.set(installationId, new Set(repositoryIds));
      installationPermissions.set(
        installationId,
        permissions ?? { metadata: "read", pull_requests: "read", issues: "read" },
      );
    },
    uninstall(installationId) {
      installations.delete(installationId);
    },
    personalAccounts: new Set(),
    addRepository(fullName, repositoryId, options) {
      repositoryIds.set(fullName.toLowerCase(), repositoryId);
      if (options?.archived) archived.add(repositoryId);
    },
    addPullRequest(pr) {
      pulls.set(`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase(), pr);
      repositoryIds.set(`${pr.owner}/${pr.repo}`.toLowerCase(), pr.repositoryId);
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  function appJwtValid(authorization: string | undefined): boolean {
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

  /** A pull request as GitHub's REST API represents it. */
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
      body: pr.body ?? null,
      head: { sha: pr.headSha, ref: pr.headRef ?? "feature", repo: headRepo },
      base: {
        sha: pr.baseSha,
        ref: pr.baseRef ?? "main",
        repo: {
          id: pr.repositoryId,
          full_name: baseFullName,
          html_url: `https://github.com/${baseFullName}`,
          fork: false,
        },
      },
    };
  }

  function send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url ?? "/", "http://github.test");
    const path = url.pathname;
    const call: RecordedCall = {
      method: req.method ?? "GET",
      path,
      query: url.search.replace(/^\?/, ""),
      ...(body === undefined ? {} : { body }),
    };
    calls.push(call);
    const faulted = double.fault?.(call) ?? null;
    if (faulted !== null) return send(res, faulted, { message: "Service unavailable" });
    if (double.outage !== null) return send(res, double.outage, { message: "Service unavailable" });
    if (double.rateLimited) {
      res.setHeader("x-ratelimit-remaining", "0");
      res.setHeader("retry-after", "60");
      return send(res, 403, { message: "API rate limit exceeded" });
    }

    const tokenRoute = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (req.method === "POST" && tokenRoute) {
      if (!appJwtValid(req.headers.authorization)) {
        return send(res, 401, { message: "A JSON web token could not be decoded" });
      }
      const installationId = Number(tokenRoute[1]);
      const granted = installations.get(installationId);
      if (!granted) return send(res, 404, { message: "Not Found" });
      // Repository names are resolved within what the installation was granted.
      const named = (body?.repositories as string[] | undefined)?.map(
        (name) =>
          [...repositoryIds].find(
            ([fullName, id]) => fullName.split("/")[1] === name.toLowerCase() && granted.has(id),
          )?.[1] ?? -1,
      );
      const requested: number[] = body?.repository_ids ?? named ?? [...granted];
      if (requested.some((id) => !granted.has(id))) {
        return send(res, 422, { message: "There is at least one repository that does not exist" });
      }
      // GitHub refuses a token asking for more than the installation accepted.
      const accepted = installationPermissions.get(installationId) ?? {};
      const asked = (body?.permissions ?? {}) as Record<string, string>;
      if (
        Object.entries(asked).some(
          ([name, level]) => !accepted[name] || (level === "write" && accepted[name] !== "write"),
        )
      ) {
        return send(res, 422, {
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
      return send(res, 201, {
        token,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: body?.permissions ?? {},
        repository_selection: "selected",
      });
    }

    if (req.method === "GET" && path === "/app") {
      if (!appJwtValid(req.headers.authorization)) {
        return send(res, 401, { message: "A JSON web token could not be decoded" });
      }
      return send(res, 200, { id: Number(appId), slug: APP_SLUG });
    }

    const pullPartRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/(files|reviews)(?:\/(\d+)(\/comments)?)?$/,
    );
    if (pullPartRoute) {
      const [, owner = "", repo = "", number = "", part = "", reviewId, comments] = pullPartRoute;
      const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(res, 404, { message: "Not Found" });
      }
      if (!grant.permissions.pull_requests) {
        return send(res, 403, { message: "Resource not accessible by integration" });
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
      if (req.method === "GET" && part === "files") {
        return send(
          res,
          200,
          pageOf(pr.files ?? []).map((file) => ({ status: "modified", ...file })),
        );
      }
      if (req.method === "GET" && part === "reviews" && reviewId && comments) {
        const review = stored.find((entry) => entry.id === Number(reviewId));
        if (!review) return send(res, 404, { message: "Not Found" });
        return send(
          res,
          200,
          review.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            start_line: comment.start_line ?? null,
            body: comment.body,
          })),
        );
      }
      if (req.method === "GET" && part === "reviews" && reviewId) {
        const review = stored.find((entry) => entry.id === Number(reviewId));
        return review ? send(res, 200, view(review)) : send(res, 404, { message: "Not Found" });
      }
      if (req.method === "GET" && part === "reviews") {
        return send(res, 200, pageOf(stored).map(view));
      }
      if (req.method === "POST" && part === "reviews" && !reviewId) {
        if (grant.permissions.pull_requests !== "write") {
          return send(res, 403, { message: "Resource not accessible by integration" });
        }
        const comments = (body?.comments ?? []) as StoredReview["comments"];
        // GitHub places a comment only on lines of the diff, a range within one hunk.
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
            return send(res, 422, {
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
          state: body?.event === "COMMENT" ? "COMMENTED" : String(body?.event ?? "PENDING"),
          commitId: String(body?.commit_id ?? pr.headSha),
          comments,
        };
        stored.push(review);
        try {
          double.afterReviewCreated?.(review);
        } catch {
          res.destroy();
          return;
        }
        return send(res, 200, view(review));
      }
    }

    const pullRoute = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (req.method === "GET" && pullRoute) {
      const [, owner = "", repo = "", number = ""] = pullRoute;
      const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      if (!pr || !grant.repositoryIds.has(pr.repositoryId)) {
        return send(res, 404, { message: "Not Found" });
      }
      const answer = pullRequestObject(pr);
      pullRequestReads += 1;
      await double.afterPullRequestRead?.(pullRequestReads);
      return send(res, 200, answer);
    }
    const installationRoute = path.match(/^\/repos\/([^/]+)\/([^/]+)\/installation$/);
    if (req.method === "GET" && installationRoute) {
      if (!appJwtValid(req.headers.authorization)) {
        return send(res, 401, { message: "A JSON web token could not be decoded" });
      }
      const [, owner = "", repo = ""] = installationRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const installation = [...installations].find(([, granted]) =>
        granted.has(repositoryId ?? -1),
      );
      if (!installation) return send(res, 404, { message: "Not Found" });
      return send(res, 200, {
        id: installation[0],
        account: { login: owner },
        repository_selection: "selected",
        permissions: installationPermissions.get(installation[0]) ?? {},
      });
    }

    const accountInstallationRoute = path.match(/^\/(orgs|users)\/([^/]+)\/installation$/);
    if (req.method === "GET" && accountInstallationRoute) {
      if (!appJwtValid(req.headers.authorization)) {
        return send(res, 401, { message: "A JSON web token could not be decoded" });
      }
      const [, , owner = ""] = accountInstallationRoute;
      // GitHub serves an organization's installation under /orgs and a person's under /users.
      const isPerson = double.personalAccounts.has(owner.toLowerCase());
      if ((accountInstallationRoute[1] === "users") !== isPerson) {
        return send(res, 404, { message: "Not Found" });
      }
      const installation = [...installations].find(
        ([, granted]) => installationOwner(granted) === owner.toLowerCase(),
      );
      if (!installation) return send(res, 404, { message: "Not Found" });
      return send(res, 200, { id: installation[0], account: { login: owner } });
    }

    if (req.method === "GET" && path === "/installation/repositories") {
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      const reached = [...repositoryIds]
        .filter(([, id]) => grant.repositoryIds.has(id))
        .sort(([, a], [, b]) => a - b)
        .map(([fullName, id]) => ({ id, full_name: fullName, archived: archived.has(id) }));
      return send(res, 200, {
        total_count: reached.length,
        repositories: reached.slice((page - 1) * perPage, page * perPage),
      });
    }

    const pullsRoute = path.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls$/);
    if (req.method === "GET" && pullsRoute) {
      const [, owner = "", repo = ""] = pullsRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      if (repositoryId === undefined || !grant.repositoryIds.has(repositoryId)) {
        return send(res, 404, { message: "Not Found" });
      }
      const state = url.searchParams.get("state") ?? "open";
      const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      // Creation order stands in for numbers; GitHub's default is newest first.
      const ascending = url.searchParams.get("direction") === "asc";
      const listed = [...pulls.values()]
        .filter(
          (pr) =>
            pr.repositoryId === repositoryId && (state === "all" || (pr.state ?? "open") === state),
        )
        .sort((a, b) => (ascending ? a.number - b.number : b.number - a.number));
      const slice = listed.slice((page - 1) * perPage, page * perPage);
      if (page * perPage < listed.length) {
        res.setHeader(
          "link",
          `<${double.url}${path}?state=${state}&per_page=${perPage}&page=${page + 1}>; rel="next"`,
        );
      }
      return send(res, 200, slice.map(pullRequestObject));
    }

    // Repository and commit reads, and a blob write, with an installation token, as a reviewer's
    // repository access uses them: scoped to the token's repositories and permissions.
    const repositoryRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)(\/commits\/([0-9a-f]+)|\/git\/blobs)?$/,
    );
    if (repositoryRoute && !path.endsWith("/installation")) {
      const [, owner = "", repo = "", rest = "", sha = ""] = repositoryRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      if (repositoryId === undefined || !grant.repositoryIds.has(repositoryId)) {
        return send(res, 404, { message: "Not Found" });
      }
      if (rest === "/git/blobs" && req.method === "POST") {
        if (grant.permissions.contents !== "write") {
          return send(res, 403, { message: "Resource not accessible by integration" });
        }
        return send(res, 201, { sha: "0".repeat(40) });
      }
      if (req.method === "GET" && rest.startsWith("/commits/")) {
        if (!grant.permissions.contents) {
          return send(res, 403, { message: "Resource not accessible by integration" });
        }
        const known = [...pulls.values()].some(
          (pr) => pr.repositoryId === repositoryId && (pr.headSha === sha || pr.baseSha === sha),
        );
        return known ? send(res, 200, { sha }) : send(res, 422, { message: "No commit found" });
      }
      if (req.method === "GET" && !rest) {
        return send(res, 200, { id: repositoryId, full_name: `${owner}/${repo}` });
      }
    }

    send(res, 404, { message: "Not Found" });
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => send(res, 500, { message: String(error) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  double.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return double;
}
