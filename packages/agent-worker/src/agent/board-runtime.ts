import { agentSecretFiles } from "@access-guild/agent-runtime/credentials";
import { type EveSessions, eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  agentModelConfig,
  checkModel,
  ModelCheckRefused,
} from "@access-guild/agent-runtime/model-api";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { z } from "zod";
import { fixThenResume, type RunAttempt } from "../board/attempt.ts";
import {
  type AgentBoardOptions,
  type BoardSettings,
  boardSettings,
  readMachineKey,
} from "../board/board-access.ts";
import { type BoardClient, refusalOf } from "../board/board-client.ts";
import {
  type BoardWorker,
  type BoardWorkerOptions,
  startBoardWorker,
} from "../board/board-worker.ts";
import { convexBoardClient } from "../board/convex-board-client.ts";
import type { Subject } from "../board/task-type.ts";

const READY_POLL_MS = 1_000;
const IDENTITY_RETRY_MS = 60_000;

const eveHealth = z.object({ status: z.string().optional() });

const log = (line: string) => console.log(`[board-worker] ${line}`);

export type AgentWorkerOptions<Request, S extends Subject, Output, Result> = Omit<
  BoardWorkerOptions<Request, S, Output, Result>,
  "checkRefusal"
>;

export function startAgentWorker<Request, S extends Subject, Output, Result>(
  options: AgentWorkerOptions<Request, S, Output, Result>,
): BoardWorker {
  return startBoardWorker({
    ...options,
    checkRefusal: (error) => (error instanceof ModelCheckRefused ? error : null),
  });
}

export interface AgentAccess {
  role: AgentRole;
  board: BoardClient;
}

export type ConnectBoard = (settings: BoardSettings, role: AgentRole) => BoardClient;

export const connectHub: ConnectBoard = ({ hubUrl, machineKeyFile }, role) =>
  convexBoardClient({ hubUrl, machineKeyFile, role });

export interface BoardRuntimeOptions<Request, S extends Subject, Output, Result>
  extends AgentBoardOptions {
  type: BoardWorkerOptions<Request, S, Output, Result>["type"];
  analysis(sessions: EveSessions, access: AgentAccess): RunAttempt<Request, Output>;
  connect?: ConnectBoard;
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

const keyInstruction = (role: AgentRole) =>
  `Store a new machine key with \`pnpm factory machine-key ${role}\`, then run \`pnpm factory resume\`.`;

export function startBoardRuntime<Request, S extends Subject, Output, Result>(
  env: NodeJS.ProcessEnv,
  options: BoardRuntimeOptions<Request, S, Output, Result>,
  onHalt: (reason: string) => void = () => {},
): BoardRuntime | null {
  const { role } = options;
  const settings = boardSettings(env, options);
  if (!settings) {
    log("off: no hub configured (HUB_URL is not set; run `pnpm factory setup`)");
    return null;
  }
  readMachineKey(settings.machineKeyFile, role);
  const board = (options.connect ?? connectHub)(settings, role);
  const stopping = new AbortController();
  let worker: BoardWorker | undefined;
  const baseUrl = `http://127.0.0.1:${env.PORT ?? "3000"}`;
  const analysis = options.analysis(
    eveSessions({
      baseUrl,
      keyFile: env.EVE_KEY_FILE ?? agentSecretFiles(role).operatorKey,
      agent: role,
    }),
    { role, board },
  );

  let becomeReady = () => {};
  const ready = new Promise<void>((resolve) => {
    becomeReady = resolve;
  });

  const halt = (cause: string, instruction: string) => {
    const failure = `config failure: ${cause}. ${instruction}`;
    log(`halted: ${failure} No work is claimed.`);
    onHalt(failure);
  };

  const run = async () => {
    await eveReady(baseUrl, stopping.signal);
    while (!stopping.signal.aborted) {
      try {
        const me = await board.whoami();
        if (me.role !== role) {
          halt(
            `the machine key in ${settings.machineKeyFile} is the ${me.role} key of machine ${me.machine}, not a key for the ${role} role`,
            keyInstruction(role),
          );
          return;
        }
        log(
          `hub identity: machine ${me.machine}, role ${me.role}; working ${options.type.kind} tasks`,
        );
        break;
      } catch (error) {
        const refusal = refusalOf(error, "key-refused", "role-refused", "hub-misconfigured");
        if (refusal) {
          halt(
            `the hub refused this machine's ${role} machine key (${refusal.code}: ${refusal.reason})`,
            keyInstruction(role),
          );
          return;
        }
        log(
          `the hub did not answer who the ${role} is (${error instanceof Error ? error.message.slice(0, 200) : "unreachable"}); no work is claimed yet, retrying in ${IDENTITY_RETRY_MS / 1000}s.`,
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
      await board.close();
    },
    async stop() {
      stopping.abort();
      await running;
      await worker?.stop();
      await board.close();
    },
  };
}
