import { AgentSessionRefused } from "@access-guild/agent-runtime/agent-session";
import { agentSecretFiles } from "@access-guild/agent-runtime/credentials";
import { type EveSessions, eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  agentModelConfig,
  checkModel,
  ModelCheckRefused,
} from "@access-guild/agent-runtime/model-api";
import { BoardError } from "@vercel/board";
import { z } from "zod";
import { fixThenResume, PAIR_AGAIN_INSTRUCTION, type RunAttempt } from "../board/attempt.ts";
import {
  type AgentBoardOptions,
  type AgentCredential,
  agentBoardAccess,
  boardSettings,
} from "../board/board-access.ts";
import {
  type BoardWorker,
  type BoardWorkerOptions,
  startBoardWorker,
} from "../board/board-worker.ts";
import type { Subject } from "../board/task-type.ts";

const READY_POLL_MS = 1_000;
const IDENTITY_RETRY_MS = 60_000;

const eveHealth = z.object({ status: z.string().optional() });

const log = (line: string) => console.log(`[board-worker] ${line}`);

export type AgentWorkerOptions<Request, S extends Subject, Output, Result> = Omit<
  BoardWorkerOptions<Request, S, Output, Result>,
  "checkRefusal" | "boardRefused"
>;

export function startAgentWorker<Request, S extends Subject, Output, Result>(
  options: AgentWorkerOptions<Request, S, Output, Result>,
): BoardWorker {
  return startBoardWorker({
    ...options,
    checkRefusal: (error) => (error instanceof ModelCheckRefused ? error : null),
    boardRefused: {
      cause: "Board gateway rejected this machine's session token (401)",
      instruction: PAIR_AGAIN_INSTRUCTION,
    },
  });
}

export interface BoardRuntimeOptions<Request, S extends Subject, Output, Result>
  extends AgentBoardOptions {
  type: BoardWorkerOptions<Request, S, Output, Result>["type"];
  analysis(sessions: EveSessions, credential: AgentCredential): RunAttempt<Request, Output>;
}

export interface BoardRuntime {
  ready: Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

async function eveReady(baseUrl: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`${baseUrl}/eve/v1/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (eveHealth.safeParse(await response.json()).data?.status === "ready") return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
}

export function startBoardRuntime<Request, S extends Subject, Output, Result>(
  env: NodeJS.ProcessEnv,
  options: BoardRuntimeOptions<Request, S, Output, Result>,
  onHalt: (reason: string) => void = () => {},
): BoardRuntime | null {
  const { role } = options;
  const settings = boardSettings(env, options);
  if (!settings) {
    log("off: no Board channel configured (run `pnpm factory board-setup`)");
    return null;
  }
  const stopping = new AbortController();
  let worker: BoardWorker | undefined;
  const access = agentBoardAccess(settings, role, (error) => {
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
  const analysis = options.analysis(
    eveSessions({
      baseUrl,
      keyFile: env.EVE_KEY_FILE ?? agentSecretFiles(role).operatorKey,
      agent: role,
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
          `Board gateway did not answer who the ${role} is (${cause}); no work is claimed yet, retrying in ${IDENTITY_RETRY_MS / 1000}s.`,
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
    const model = agentModelConfig(role, env);
    worker = startAgentWorker({
      board,
      channel: settings.channel,
      trustedProducer: settings.trustedProducer,
      deadlineMs: settings.deadlineMs,
      type: options.type,
      run: analysis,
      ...(env.MODEL_API_URL
        ? { modelCheck: (signal: AbortSignal) => checkModel(model, signal) }
        : {}),
      onHalt,
      log,
    });
    becomeReady();
  };
  const running = run().catch((error: unknown) => {
    const cause = error instanceof Error ? error.message : String(error);
    if (stopping.signal.aborted) return log(`stopped: ${cause}`);
    const failure = `config failure: the Board runtime stopped: ${cause}. ${fixThenResume(`see the ${role}'s log`)}`;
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
