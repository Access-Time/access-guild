import { join } from "node:path";
import { BoardError } from "@vercel/board";
import { acceptanceFixtures } from "./acceptance-fixtures.ts";
import { boardSettings, reviewerBoard } from "./board-access.ts";
import { DEFAULT_SECRET_FILES, readCredential } from "./credentials.ts";
import { type EveSessions, eveSessions } from "./eve-session.ts";
import { fileEventCursor } from "./event-cursor.ts";
import { bridgeRepositorySource } from "./repository-access.ts";
import { repositoryWorkspace } from "./repository-workspace.ts";
import { reviewAnalysis } from "./review-analysis.ts";
import { DEFAULT_WORKSPACE_DIR } from "./review-tools.ts";
import { type ReviewAnalysis, type ReviewWorker, startReviewWorker } from "./review-worker.ts";

const READY_POLL_MS = 1_000;
/** The reviewer's own Board volume: only its processed event-feed cursor lives there. */
const DEFAULT_BOARD_STATE_DIR = "/var/lib/reviewer/board";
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
 * with repository access from the GitHub bridge for the task the reviewer holds. A task that
 * `pnpm factory board-verify` made is read from the fixture that run staged for it instead (see
 * `acceptanceFixtures`). Repository access is checked when a review needs it: a missing bridge URL
 * or key fails that task as a configuration problem and halts the worker, with the fix in the
 * cause; a repository the bridge refuses fails only its task.
 */
export function runtimeAnalysis(env: NodeJS.ProcessEnv, sessions: EveSessions): ReviewAnalysis {
  const workspace = repositoryWorkspace(env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR);
  const fixtures = acceptanceFixtures(workspace.root);
  return reviewAnalysis({
    sessions,
    workspace,
    sourceFor: ({ request, taskId, signal }) =>
      fixtures.sourceFor(request) ??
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
 * ready, confirms who the Board credential is, then runs the review worker. Returns null when no
 * review channel is configured. A partial configuration or a missing credential throws, which
 * stops startup with the cause.
 */
export function startBoardRuntime(env: NodeJS.ProcessEnv = process.env): BoardRuntime | null {
  const settings = boardSettings(env);
  if (!settings) {
    log("off: no Board review channel configured (run `pnpm factory board-setup`)");
    return null;
  }
  // Fail closed at startup rather than at the first Board call.
  readCredential(settings.tokenFile, "Board credential");
  const board = reviewerBoard(settings);
  const baseUrl = `http://127.0.0.1:${env.PORT ?? "3000"}`;
  const analysis = runtimeAnalysis(
    env,
    eveSessions({ baseUrl, keyFile: env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey }),
  );
  const stopping = new AbortController();
  let worker: ReviewWorker | undefined;

  const run = async () => {
    await eveReady(baseUrl, stopping.signal);
    while (!stopping.signal.aborted) {
      try {
        const me = await board.me();
        log(
          `Board identity ${me.actor}; working channel ${settings.channel} for ${settings.trustedProducer}`,
        );
        break;
      } catch (error) {
        const cause = error instanceof BoardError ? `${error.status} ${error.code}` : "unreachable";
        log(
          `Board credential not accepted (${cause}); no work is claimed. Fix it with \`pnpm factory board-setup\`; retrying in ${IDENTITY_RETRY_MS / 1000}s.`,
        );
        await new Promise((resolve) => setTimeout(resolve, IDENTITY_RETRY_MS));
      }
    }
    if (stopping.signal.aborted) return;
    worker = startReviewWorker({
      board,
      channel: settings.channel,
      trustedProducer: settings.trustedProducer,
      deadlineMs: settings.deadlineMs,
      eventCursor: fileEventCursor(
        join(env.BOARD_STATE_DIR ?? DEFAULT_BOARD_STATE_DIR, "event-cursor.json"),
        `${settings.team}/${settings.name ?? "default"}#${settings.channel}`,
      ),
      analysis,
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
