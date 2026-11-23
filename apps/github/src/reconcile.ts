import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { BoardError } from "@vercel/board";
import {
  type Admission,
  admitPullRequest,
  type BridgeConfig,
  BridgeConfigError,
  DeadlineExceeded,
  type ReviewTaskBoard,
  withinDeadline,
} from "./admission.ts";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
  type OpenPullRequest,
} from "./github-app.ts";
import { obsoleteTasks, ReviewTasksTruncated, reviewTasksOf } from "./supersession.ts";

/** How often the deployment's schedule runs reconciliation (`*\/5 * * * *`). */
export const RECONCILE_INTERVAL_MS = 5 * 60_000;

export interface ReconcileOptions {
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BridgeConfig;
  board: ReviewTaskBoard;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  /** Clock for the scan window of scheduled runs. */
  now?: () => number;
  /** Whole-run budget, kept below the function's maximum duration. */
  budgetMs?: number;
  /** Budget of each PR's admission, as for one webhook delivery. */
  admissionDeadlineMs?: number;
  /** Open PRs a run considers at most; larger sets are covered by consecutive runs. */
  pullRequestsPerRun?: number;
  /** Pages of 100 open PRs read per repository at most. */
  maxPages?: number;
}

const DEFAULT_BUDGET_MS = 40_000;
const DEFAULT_ADMISSION_DEADLINE_MS = 8_000;
const DEFAULT_PULL_REQUESTS_PER_RUN = 100;
const DEFAULT_MAX_PAGES = 10;
/** Vercel recommends a random `CRON_SECRET` of at least 16 characters. */
const MIN_SECRET_LENGTH = 16;
const RETRY = "the next reconciliation run retries";

type RunKind = "scheduled" | "operator";

interface RepositoryReport {
  repository: string;
  outcome: "listed" | "truncated" | "rejected" | "failed";
  openPullRequests?: number;
  reason?: string;
}

interface Candidate extends OpenPullRequest {
  installationId: number;
}

type PullRequestReport = {
  repository: string;
  pr: number;
  head: string;
  outcome: Admission["outcome"] | "current";
  status?: number;
} & Record<string, unknown>;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time check of `Authorization: Bearer <secret>`, as Vercel sends `CRON_SECRET`. */
function authorized(header: string | null, secret: string): boolean {
  return header !== null && timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

/** Why GitHub refused or failed a repository's listing, as a recoverable report. */
function repositoryFailure(error: unknown): Pick<RepositoryReport, "outcome" | "reason"> {
  if (error instanceof GitHubAccessDenied) {
    return {
      outcome: "rejected",
      reason:
        "the App installation cannot reach the repository (not installed, uninstalled or not selected)",
    };
  }
  if (error instanceof GitHubAppRejected) {
    return { outcome: "failed", reason: `bridge misconfigured: ${error.message}` };
  }
  if (error instanceof GitHubUnavailable) {
    return { outcome: "failed", reason: `GitHub unavailable (${error.message}); ${RETRY}` };
  }
  return {
    outcome: "failed",
    reason: `listing did not finish (${error instanceof Error ? error.name : "error"}); ${RETRY}`,
  };
}

/**
 * The bridge's reconciliation route. Authenticated by `CRON_SECRET`, it lists the open PRs of
 * every enabled repository through the App installation that reaches it, and admits any whose
 * current head lacks its automatic review task (or still has unsuperseded older work) through
 * the same admission as webhook deliveries. Progress lives only in GitHub and Board: a PR whose
 * Board state already matches costs one Board read, and an interrupted or failed run leaves
 * nothing for the next run to resume but the same comparison.
 */
export function createReconcileHandler(
  options: ReconcileOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const admissionDeadlineMs = options.admissionDeadlineMs ?? DEFAULT_ADMISSION_DEADLINE_MS;
  const perRun = options.pullRequestsPerRun ?? DEFAULT_PULL_REQUESTS_PER_RUN;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  return async (request) => {
    const started = performance.now();
    const receivedAt = new Date(now());
    const runId = randomUUID();
    // Vercel's scheduler marks its invocations; anything else authenticated is the operator.
    const run: RunKind = request.headers.has("x-vercel-cron-schedule") ? "scheduled" : "operator";
    const finish = (status: number, outcome: string, details: Record<string, unknown>) => {
      log({ event: "reconciliation", runId, run, status, outcome, ...details });
      return Response.json({ outcome, runId, run, ...details }, { status });
    };

    if (request.method !== "GET" && request.method !== "POST") {
      return finish(405, "rejected", { reason: "method not allowed" });
    }
    let config: BridgeConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        return finish(500, "failed", { reason: `bridge misconfigured: ${error.message}` });
      }
      throw error;
    }
    if (!config.reconciliationSecret) {
      return finish(500, "failed", { reason: "bridge misconfigured: CRON_SECRET is not set" });
    }
    if (config.reconciliationSecret.length < MIN_SECRET_LENGTH) {
      return finish(500, "failed", {
        reason: `bridge misconfigured: CRON_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
      });
    }
    if (!authorized(request.headers.get("authorization"), config.reconciliationSecret)) {
      return finish(401, "rejected", { reason: "missing or wrong reconciliation secret" });
    }
    const fromParam = new URL(request.url).searchParams.get("from");
    if (fromParam !== null && !/^\d{1,9}$/.test(fromParam)) {
      return finish(400, "rejected", { reason: "from must be a non-negative integer" });
    }

    const runDeadline = AbortSignal.timeout(budgetMs);
    const remaining = () => budgetMs - (performance.now() - started);

    // 1. What should be on Board: the open PRs of every enabled repository the App can reach.
    const repositories: RepositoryReport[] = [];
    const candidates: Candidate[] = [];
    const github = new GitHubApp({
      apiUrl: config.githubApiUrl,
      appId: config.appId,
      privateKey: config.privateKey,
      signal: runDeadline,
      ...(options.githubFetch ? { fetch: options.githubFetch } : {}),
    });
    for (const repository of [...config.allowedRepositories].sort()) {
      let report: RepositoryReport;
      try {
        const installationId = await github.repositoryInstallation(repository);
        const token = await github.installationToken(installationId, repository);
        const { pulls, truncated } = await github.openPullRequests(token, repository, maxPages);
        candidates.push(...pulls.map((pr) => ({ ...pr, installationId })));
        report = {
          repository,
          outcome: truncated ? "truncated" : "listed",
          openPullRequests: pulls.length,
          ...(truncated
            ? { reason: `more than ${maxPages * 100} open PRs; only the oldest are reconciled` }
            : {}),
        };
      } catch (error) {
        report = { repository, ...repositoryFailure(error) };
      }
      repositories.push(report);
      log({ event: "reconciliation.repository", runId, run, ...report });
    }

    // 2. This run's window of them, in a stable order. Scheduled runs move the window on each
    // interval, wrapping around, so consecutive runs cover every PR without remembering where
    // the last one ended. The operator walks the list from a position to its end instead.
    candidates.sort(
      (a, b) =>
        a.repository.full_name.toLowerCase().localeCompare(b.repository.full_name.toLowerCase()) ||
        a.number - b.number,
    );
    const total = candidates.length;
    let from = 0;
    if (fromParam !== null) from = Number(fromParam) % Math.max(total, 1);
    else if (total > perRun) {
      from = (Math.floor(receivedAt.getTime() / RECONCILE_INTERVAL_MS) * perRun) % total;
    }
    const window = fromParam === null ? Math.min(perRun, total) : Math.min(perRun, total - from);

    // 3. Compare each with Board; admit through the webhook's admission where they differ.
    let producerActor: Promise<string> | undefined;
    const actor = () => {
      producerActor ??= options.board.me().then(
        (me) => me.actor,
        (error: unknown) => {
          producerActor = undefined;
          throw error;
        },
      );
      return producerActor;
    };
    const reconcile = async (
      candidate: Candidate,
      deadline: AbortSignal,
    ): Promise<PullRequestReport> => {
      const subject = {
        repository: candidate.repository.full_name,
        pr: candidate.number,
        head: candidate.headSha,
      };
      try {
        const tasks = await withinDeadline(
          (async () =>
            reviewTasksOf(options.board, {
              channel: config.reviewChannel,
              repository: candidate.repository.full_name,
              pr: candidate.number,
              producerActor: await actor(),
            }))(),
          deadline,
        );
        const automatic = tasks.find(
          (task) => task.labels?.trigger === "automatic" && task.labels?.head === candidate.headSha,
        );
        if (obsoleteTasks(tasks, candidate.headSha).length === 0) {
          if (automatic) return { ...subject, outcome: "current", taskId: automatic.id };
          if (candidate.draft) {
            return { ...subject, outcome: "current", reason: "draft deferred until ready" };
          }
        }
      } catch (error) {
        if (error instanceof ReviewTasksTruncated) {
          return { ...subject, outcome: "failed", status: 503, reason: error.message };
        }
        return {
          ...subject,
          outcome: "failed",
          status: 503,
          reason: `Board did not list the PR's review tasks${error instanceof DeadlineExceeded ? " in time" : ""}; ${RETRY}`,
          ...(error instanceof BoardError ? { boardError: error.code } : {}),
        };
      }
      // The listing's head only chose to look: admission reads the PR's current state itself.
      try {
        const admission = await admitPullRequest(
          {
            number: candidate.number,
            repository: candidate.repository,
            installationId: candidate.installationId,
            source: {
              kind: "github-reconciliation",
              run,
              runId,
              installationId: candidate.installationId,
              receivedAt: receivedAt.toISOString(),
            },
          },
          {
            config,
            board: options.board,
            deadline,
            retry: RETRY,
            ...(options.githubFetch ? { githubFetch: options.githubFetch } : {}),
          },
        );
        return {
          ...subject,
          outcome: admission.outcome,
          status: admission.status,
          ...admission.details,
        };
      } catch (error) {
        return {
          ...subject,
          outcome: "failed",
          status: 500,
          reason: `admission did not finish (${error instanceof Error ? error.name : "error"}); ${RETRY}`,
        };
      }
    };

    const pullRequests: PullRequestReport[] = [];
    let unreached = 0;
    for (let index = 0; index < window; index++) {
      if (remaining() < admissionDeadlineMs) {
        unreached = window - index;
        break;
      }
      const candidate = candidates[(from + index) % total] as Candidate;
      const deadline = AbortSignal.any([runDeadline, AbortSignal.timeout(admissionDeadlineMs)]);
      const report = await reconcile(candidate, deadline);
      pullRequests.push(report);
      log({ event: "reconciliation.pull_request", runId, run, ...report });
    }

    const visited = pullRequests.length;
    const scan = {
      total,
      from,
      visited,
      next: total === 0 ? 0 : (from + visited) % total,
      complete: visited === total,
      ...(unreached > 0 ? { unreached } : {}),
    };
    const failed =
      unreached > 0 ||
      repositories.some((repo) => repo.outcome === "failed" || repo.outcome === "truncated") ||
      pullRequests.some((pr) => pr.outcome === "failed");
    return finish(failed ? 503 : 200, failed ? "failed" : "reconciled", {
      ...(failed ? { reason: `some work was not reconciled; ${RETRY}` } : {}),
      scan,
      repositories,
      pullRequests,
    });
  };
}
