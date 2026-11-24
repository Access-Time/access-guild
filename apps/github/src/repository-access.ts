import { createHash, timingSafeEqual } from "node:crypto";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { type Board, BoardError } from "@vercel/board";
import { z } from "zod";
import {
  type BridgeConfig,
  BridgeConfigError,
  DeadlineExceeded,
  withinDeadline,
} from "./admission.ts";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
} from "./github-app.ts";

/** The Board reads the route needs: its own identity and a task's thread root. */
export type RepositoryAccessBoard = Pick<Board, "me" | "thread">;

export interface RepositoryAccessOptions {
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BridgeConfig;
  board: RepositoryAccessBoard;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  deadlineMs?: number;
}

/** The only permissions a grant can carry; `contents` is required, the rest when accepted. */
const REQUIRED = "contents";
const OPTIONAL_READS = ["metadata", "pull_requests", "issues", "checks", "statuses"] as const;
/** A random key of this length is far beyond guessing; shorter values are refused. */
const MIN_KEY_LENGTH = 32;
const DEFAULT_DEADLINE_MS = 8_000;

const body = z.object({ taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }).strict();

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * `POST /api/github/repository-access`: a read-only GitHub capability for the repository of a
 * review task the reviewer currently holds. The App key never leaves the bridge; the reviewer
 * gets an installation token scoped to that one repository with `contents: read` (plus metadata,
 * pull request, issue (linked requirements), check and status reads when the installation
 * accepted them), which expires
 * within an hour. The reviewer authenticates with `REVIEWER_ACCESS_KEY`; the task, not the
 * caller, names the repository: it must be a review task the bridge producer made in the review
 * channel, held by a live claim, for a repository still enabled. Nothing is written anywhere,
 * and the token is never logged.
 */
export function createRepositoryAccessHandler(
  options: RepositoryAccessOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return async (request) => {
    let taskId: string | undefined;
    const refuse = (status: number, outcome: string, reason: string) => {
      log({ event: "repository-access", outcome, status, reason, ...(taskId ? { taskId } : {}) });
      return Response.json(
        { outcome, reason },
        { status, headers: { "cache-control": "no-store" } },
      );
    };
    if (request.method !== "POST") return refuse(405, "rejected", "method not allowed");
    let config: BridgeConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        return refuse(500, "failed", `bridge misconfigured: ${error.message}`);
      }
      throw error;
    }
    const key = config.reviewerAccessKey;
    if (!key || key.length < MIN_KEY_LENGTH) {
      return refuse(
        500,
        "failed",
        `bridge misconfigured: REVIEWER_ACCESS_KEY is unset or shorter than ${MIN_KEY_LENGTH} characters`,
      );
    }
    const authorization = request.headers.get("authorization");
    if (!authorization || !timingSafeEqual(digest(authorization), digest(`Bearer ${key}`))) {
      return refuse(401, "rejected", "missing or wrong reviewer access key");
    }
    const parsed = body.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) return refuse(400, "rejected", "body must be { taskId }");
    taskId = parsed.data.taskId;

    const signal = AbortSignal.timeout(deadlineMs);
    try {
      return await withinDeadline(grant(taskId, config, signal), signal);
    } catch (error) {
      if (error instanceof Refused) return refuse(error.status, error.outcome, error.message);
      if (error instanceof GitHubAccessDenied) {
        return refuse(
          403,
          "rejected",
          "the App installation cannot reach the repository (not installed, uninstalled or not selected)",
        );
      }
      if (error instanceof GitHubAppRejected) {
        return refuse(500, "failed", `bridge misconfigured: ${error.message}`);
      }
      if (error instanceof GitHubUnavailable || error instanceof DeadlineExceeded) {
        return refuse(503, "failed", `GitHub unavailable (${error.message}); retry`);
      }
      if (error instanceof BoardError) {
        if (error.status === 404) return refuse(404, "rejected", "no such review task");
        return refuse(503, "failed", `Board unavailable (${error.status} ${error.code}); retry`);
      }
      throw error;
    }
  };

  async function grant(taskId: string, config: BridgeConfig, signal: AbortSignal) {
    const [me, { message: root }] = await Promise.all([
      options.board.me(),
      options.board.thread(taskId, { limit: 1 }),
    ]);
    if (!root.task || root.re !== null || root.channel !== config.reviewChannel) {
      throw new Refused(403, "not a review task in the review channel");
    }
    if (root.task.by !== me.actor || root.labels.kind !== "review") {
      throw new Refused(403, "not a review task this bridge admitted");
    }
    const claimed =
      root.task.state === "claimed" && Date.parse(root.task.claim?.until ?? "") > Date.now();
    if (!claimed) throw new Refused(409, `task is ${root.task.state}, not held by a claim`);
    let review: ReviewRequest;
    try {
      review = parseReviewTaskText(root.text);
    } catch {
      throw new Refused(403, "task carries no valid review request");
    }
    const { repository } = review;
    const enabled = config.allowedRepositories.some(
      (name) => name.toLowerCase() === repository.fullName.toLowerCase(),
    );
    if (!enabled) throw new Refused(403, `${repository.fullName} is not an enabled repository`);

    const github = new GitHubApp({
      apiUrl: config.githubApiUrl,
      appId: config.appId,
      privateKey: config.privateKey,
      signal,
      ...(options.githubFetch ? { fetch: options.githubFetch } : {}),
    });
    const installation = await github.repositoryInstallationGrant(repository.fullName);
    if (!installation.permissions[REQUIRED]) {
      throw new Refused(
        403,
        "the App installation lacks Contents read; grant Repository contents: Read-only in the App settings",
      );
    }
    const permissions: Record<string, "read"> = { [REQUIRED]: "read" };
    for (const name of OPTIONAL_READS) {
      if (installation.permissions[name]) permissions[name] = "read";
    }
    const { token, expiresAt } = await github.readToken(
      installation.id,
      repository.id,
      permissions,
    );
    log({
      event: "repository-access",
      outcome: "granted",
      status: 200,
      taskId,
      repository: repository.fullName,
      permissions,
      expiresAt,
    });
    return Response.json(
      {
        token,
        expiresAt,
        repository: {
          id: repository.id,
          fullName: repository.fullName,
          cloneUrl: `${repository.url}.git`,
        },
        permissions,
        apiUrl: config.githubApiUrl,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
}

class Refused extends Error {
  readonly status: number;
  readonly outcome = "rejected";

  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
  }
}
