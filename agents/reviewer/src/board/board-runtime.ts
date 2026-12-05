import { AgentSessionRefused } from "@access-guild/agent-runtime/agent-session";
import { type EveSessions, eveSessions } from "@access-guild/agent-runtime/eve-session";
import { checkModel } from "@access-guild/agent-runtime/model-api";
import { fixThenResume, PAIR_AGAIN_INSTRUCTION } from "@access-guild/board-worker";
import { BoardError } from "@vercel/board";
import { type ReviewAnalysisOptions, reviewAnalysis } from "../analysis/review-analysis.ts";
import { DEFAULT_SECRET_FILES } from "../credentials.ts";
import { modelApiConfig } from "../model/model-api.ts";
import { DEFAULT_WORKSPACE_DIR } from "../tools/review-tools.ts";
import { bridgeRepositorySource, repositoryWorkspace } from "../workspace/review-repository.ts";
import { boardSettings, type ReviewerCredential, reviewerBoardAccess } from "./board-access.ts";
import { type ReviewAnalysis, type ReviewWorker, startReviewWorker } from "./review-worker.ts";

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

export type RepositorySourceFor = ReviewAnalysisOptions["sourceFor"];

export function runtimeAnalysis(
  env: NodeJS.ProcessEnv,
  sessions: EveSessions,
  credential: ReviewerCredential,
  sourceFor: RepositorySourceFor = bridgeSourceFor(env, credential),
): ReviewAnalysis {
  const workspace = repositoryWorkspace(env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR);
  return reviewAnalysis({
    sessions,
    workspace,
    sourceFor,
  });
}

function bridgeSourceFor(
  env: NodeJS.ProcessEnv,
  credential: ReviewerCredential,
): RepositorySourceFor {
  return ({ request, taskId, signal }) =>
    bridgeRepositorySource({
      bridgeUrl: env.BRIDGE_URL?.trim() ?? "",
      credential,
      taskId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      headSha: request.pullRequest.head.sha,
      signal,
    });
}

export interface BoardRuntime {
  ready: Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

export function startBoardRuntime(
  env: NodeJS.ProcessEnv = process.env,
  onHalt: (reason: string) => void = () => {},
): BoardRuntime | null {
  const settings = boardSettings(env);
  if (!settings) {
    log("off: no Board review channel configured (run `pnpm factory board-setup`)");
    return null;
  }
  const stopping = new AbortController();
  let worker: ReviewWorker | undefined;
  // Fails closed at startup, naming the credential, rather than at the first Board call.
  const access = reviewerBoardAccess(settings, (error) => {
    if (error instanceof AgentSessionRefused) {
      log(
        `halted: config failure: ${error.message}. ${PAIR_AGAIN_INSTRUCTION} No more work is claimed.`,
      );
      stopping.abort();
      void worker?.stop();
      onHalt(`config failure: ${error.message}. ${PAIR_AGAIN_INSTRUCTION}`);
      return;
    }
    log(
      `Board session renewal failed (${error instanceof Error ? error.message : "unknown"}); the current token works until it expires, retrying in a minute.`,
    );
  });
  const { board, credential } = access;
  const baseUrl = `http://127.0.0.1:${env.PORT ?? "3000"}`;
  const analysis = runtimeAnalysis(
    env,
    eveSessions({
      baseUrl,
      keyFile: env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey,
      agent: "reviewer",
    }),
    credential,
  );

  let becomeReady = () => {};
  const ready = new Promise<void>((resolve) => {
    becomeReady = resolve;
  });

  const run = async () => {
    await eveReady(baseUrl, stopping.signal);
    while (!stopping.signal.aborted) {
      try {
        await access.ready();
        const me = await board.me();
        log(
          `Board identity ${me.actor} through the Board gateway; working channel ${settings.channel} for ${settings.trustedProducer} (paired machine ${credential.session.name()})`,
        );
        break;
      } catch (error) {
        if (error instanceof AgentSessionRefused) {
          log(
            `halted: config failure: ${error.message}. ${PAIR_AGAIN_INSTRUCTION} No work is claimed.`,
          );
          onHalt(`config failure: ${error.message}. ${PAIR_AGAIN_INSTRUCTION}`);
          return;
        }
        if (error instanceof BoardError && error.status === 401) {
          const refused = `config failure: Board gateway rejected this machine's session token (401 ${error.code}). ${PAIR_AGAIN_INSTRUCTION}`;
          log(`halted: ${refused} No work is claimed.`);
          onHalt(refused);
          return;
        }
        const cause =
          error instanceof BoardError
            ? `${error.status} ${error.code}`
            : error instanceof Error && error.message.startsWith("the bridge")
              ? error.message
              : "unreachable";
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
      board,
      channel: settings.channel,
      trustedProducer: settings.trustedProducer,
      deadlineMs: settings.deadlineMs,
      analysis,
      // Each claimed task first checks that this reviewer's model can serve it; when it cannot,
      // the task goes back to ready for any reviewer whose model can.
      ...(env.MODEL_API_URL
        ? { modelCheck: (signal: AbortSignal) => checkModel(modelApiConfig(env), signal) }
        : {}),
      onHalt,
      log,
    });
    becomeReady();
  };
  const running = run().catch((error: unknown) => {
    const cause = error instanceof Error ? error.message : String(error);
    if (stopping.signal.aborted) return log(`stopped: ${cause}`);
    const failure = `config failure: the Board runtime stopped: ${cause}. ${fixThenResume("see the reviewer's log")}`;
    log(`halted: ${failure}`);
    onHalt(failure);
  });

  return {
    ready,
    async drain() {
      stopping.abort();
      await running;
      await worker?.drain();
      access.stop();
    },
    async stop() {
      stopping.abort();
      access.stop();
      await running;
      await worker?.stop();
    },
  };
}
