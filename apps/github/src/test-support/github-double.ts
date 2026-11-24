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
}

/** GitHub's repository roles; `none` is an existing account without access. */
export type RepositoryRole = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** GitHub's legacy base permission for a role: maintain reads as write, triage as read. */
const BASE_PERMISSION: Record<RepositoryRole, string> = {
  admin: "admin",
  maintain: "write",
  write: "write",
  triage: "read",
  read: "read",
  none: "none",
};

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
  /** Gives an account a role on a repository, as adding a collaborator or team does. */
  grantRole(repositoryId: number, login: string, role: RepositoryRole): void;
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
  close(): Promise<void>;
}

export async function startGitHubDouble(): Promise<GitHubDouble> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appId = "424242";
  const installations = new Map<number, Set<number>>();
  const installationPermissions = new Map<number, Record<string, "read" | "write">>();
  const pulls = new Map<string, PullRequestFixture>();
  const repositoryIds = new Map<string, number>();
  const roles = new Map<string, RepositoryRole>();
  const tokens = new Map<
    string,
    { installationId: number; repositoryIds: Set<number>; permissions: Record<string, string> }
  >();
  const calls: RecordedCall[] = [];
  const mintedTokens: string[] = [];
  let pullRequestReads = 0;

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
    addPullRequest(pr) {
      pulls.set(`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase(), pr);
      repositoryIds.set(`${pr.owner}/${pr.repo}`.toLowerCase(), pr.repositoryId);
    },
    grantRole(repositoryId, login, role) {
      roles.set(`${repositoryId}:${login.toLowerCase()}`, role);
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

    const permissionRoute = path.match(
      /^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/,
    );
    if (req.method === "GET" && permissionRoute) {
      const [, owner = "", repo = "", login = ""] = permissionRoute;
      const repositoryId = repositoryIds.get(`${owner}/${repo}`.toLowerCase());
      const grant = tokens.get(req.headers.authorization?.replace(/^(token|Bearer) /, "") ?? "");
      if (!grant) return send(res, 401, { message: "Bad credentials" });
      if (repositoryId === undefined || !grant.repositoryIds.has(repositoryId)) {
        return send(res, 404, { message: "Not Found" });
      }
      const role = roles.get(`${repositoryId}:${decodeURIComponent(login).toLowerCase()}`);
      // GitHub answers 404 for an account it does not know.
      if (!role) return send(res, 404, { message: "Not Found" });
      return send(res, 200, {
        permission: BASE_PERMISSION[role],
        role_name: role,
        user: { login: decodeURIComponent(login), id: 1, type: "User" },
      });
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
