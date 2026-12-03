import { type EveSessions, eveSessions } from "@access-guild/agent-runtime/eve-session";
import { checkModel } from "@access-guild/agent-runtime/model-endpoint";
import { BoardError } from "@vercel/board";
import { acceptanceFixtures, acceptanceFixturesEnabled } from "./acceptance-fixtures.ts";
import { boardSettings, reviewerBoard } from "./board-access.ts";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";
import { endpointModelConfig } from "./model-endpoint.ts";
import { bridgeRepositorySource } from "./repository-access.ts";
import { repositoryWorkspace } from "./repository-workspace.ts";
import { reviewAnalysis } from "./review-analysis.ts";
import { DEFAULT_WORKSPACE_DIR } from "./review-tools.ts";
import {
  type ReviewAnalysis,
  type ReviewWorker,
  type ReviewWorkerOptions,
  startReviewWorker,
} from "./review-worker.ts";

const READY_POLL_MS = 1_000;
const IDENTITY_RETRY_MS = 60_000;

const log = (line: string) => console.log(`[board-worker] ${line}`);

/** Waits until this process's Eve API answers ready, so a claim is never taken before work can run. */
async function eveReady(baseUrl: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`${baseUrl}/eve/v1/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (((await response.json()) as { status?: string }).status === "ready") return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
}

/**
 * The review analysis the Board worker runs: real Eve sessions over the attempt's pinned snapshot,
 * with repository access from the GitHub bridge for the task the reviewer holds. Only when the
 * operator set `REVIEW_ACCEPTANCE_FIXTURES=on` for `pnpm factory board-verify`, a task the bridge
 * admitted for that run is read from the fixture it staged for its request instead (see
 * `acceptanceFixtures`); otherwise staged files are never read. Repository access is checked
 * when a review needs it: a missing bridge URL or key fails that task as a configuration problem
 * and halts the worker, with the fix in the cause; a repository the bridge refuses fails only its
 * task.
 */
export function runtimeAnalysis(env: NodeJS.ProcessEnv, sessions: EveSessions): ReviewAnalysis {
  const workspace = repositoryWorkspace(env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR);
  const fixtures = acceptanceFixturesEnabled(env) ? acceptanceFixtures(workspace.root) : null;
  return reviewAnalysis({
    sessions,
    workspace,
    sourceFor: ({ request, taskId, signal }) =>
      fixtures?.sourceFor(request) ??
      bridgeRepositorySource({
        bridgeUrl: env.GITHUB_BRIDGE_URL?.trim() ?? "",
        keyFile: env.BRIDGE_KEY_FILE ?? DEFAULT_SECRET_FILES.bridgeKey,
        taskId,
        repository: { id: request.repository.id, fullName: request.repository.fullName },
        headSha: request.pullRequest.head.sha,
        signal,
      }),
  });
}

export interface BoardRuntime {
  stop(): Promise<void>;
}

/**
 * Starts the reviewer's Board lifecycle inside the Eve server process: it waits for Eve to be
 * ready, confirms the actor the Board gateway gives it, then runs the review worker. Returns null
 * when no review channel is configured. A partial configuration or a missing reviewer access key
 * throws, which stops startup with the cause. A gateway that rejects the key (401) is a
 * configuration error: nothing is claimed until the operator fixes it and restarts the reviewer.
 * A gateway that cannot answer is retried, as a Board outage is.
 */
export function startBoardRuntime(
  env: NodeJS.ProcessEnv = process.env,
  /** Worker timing for a rehearsal of the runtime (short leases); production uses the defaults. */
  timing: Pick<
    ReviewWorkerOptions,
    "leaseSeconds" | "claimWaitSeconds" | "releasedBackoffMs" | "retryDelayMs"
  > = {},
): BoardRuntime | null {
  const settings = boardSettings(env);
  if (!settings) {
    log("off: no Board review channel configured (run `pnpm factory board-setup`)");
    return null;
  }
  // Fails closed at startup, naming the key, rather than at the first Board call.
  const board = reviewerBoard(settings);
  const baseUrl = `http://127.0.0.1:${env.PORT ?? "3000"}`;
  const analysis = runtimeAnalysis(
    env,
    eveSessions({
      baseUrl,
      keyFile: env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey,
      agent: "reviewer",
    }),
  );
  const stopping = new AbortController();
  let worker: ReviewWorker | undefined;

  const run = async () => {
    await eveReady(baseUrl, stopping.signal);
    while (!stopping.signal.aborted) {
      try {
        const me = await board.me();
        log(
          `Board identity ${me.actor} through the Board gateway; working channel ${settings.channel} for ${settings.trustedProducer}`,
        );
        break;
      } catch (error) {
        if (error instanceof BoardError && error.status === 401) {
          log(
            "halted: config failure: Board gateway rejected the reviewer access key (401): the bridge's REVIEWER_ACCESS_KEY and the reviewer's key differ. Fix it (run `pnpm factory bridge-access` and store that key as the bridge's REVIEWER_ACCESS_KEY) and restart the reviewer (`pnpm factory up`); no work is claimed.",
          );
          return;
        }
        const cause = error instanceof BoardError ? `${error.status} ${error.code}` : "unreachable";
        log(
          `Board gateway did not answer who the reviewer is (${cause}); no work is claimed yet, retrying in ${IDENTITY_RETRY_MS / 1000}s.`,
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, IDENTITY_RETRY_MS);
          stopping.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    }
    if (stopping.signal.aborted) return;
    worker = startReviewWorker({
      ...timing,
      board,
      channel: settings.channel,
      trustedProducer: settings.trustedProducer,
      deadlineMs: settings.deadlineMs,
      analysis,
      // Each claimed task first checks that this reviewer's model can serve it; when it cannot,
      // the task goes back to ready for any reviewer whose model can.
      ...(env.MODEL_ENDPOINT_URL
        ? { modelCheck: (signal: AbortSignal) => checkModel(endpointModelConfig(env), signal) }
        : {}),
      log,
    });
  };
  const running = run().catch((error: unknown) =>
    log(`stopped: ${error instanceof Error ? error.message : String(error)}`),
  );

  return {
    async stop() {
      stopping.abort();
      await running;
      await worker?.stop();
    },
  };
}
