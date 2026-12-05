import type { Board, MessageView } from "@vercel/board";
import { type AgentWorkerOptions, startAgentWorker } from "../src/agent/board-runtime.ts";
import type { RunAttempt } from "../src/board/attempt.ts";
import {
  type BoardWorker,
  type BoardWorkerOptions,
  startBoardWorker,
} from "../src/board/board-worker.ts";
import {
  admitBuildTask,
  BUILD_CHANNEL,
  type BuildOutput,
  type BuildRequest,
  type BuildResult,
  type BuildSubject,
  buildTaskType,
  recordsIn,
  storedResults,
} from "./build-task.ts";
import { type Fault, type LocalBoard, startLocalBoard, type WorkerProcess } from "./local-board.ts";
import { until } from "./worker-harness.ts";

type BuildRun = RunAttempt<BuildRequest, BuildOutput>;
export type BuildWorkerOptions = Partial<
  BoardWorkerOptions<BuildRequest, BuildSubject, BuildOutput, BuildResult>
>;
type BuildAgentWorkerOptions = Partial<
  AgentWorkerOptions<BuildRequest, BuildSubject, BuildOutput, BuildResult>
>;

export const PAST_LEASE_MS = 6 * 60_000;

export interface BuildBoard {
  producer: Board;
  outsider: Board;
  worker: Board;
  workerActor: string;
  workerProcess(key?: string): Promise<WorkerProcess>;
  intercept(fault: Fault | null): void;
  start(run: BuildRun, options?: BuildWorkerOptions): BoardWorker;
  startAgent(run: BuildRun, options?: BuildAgentWorkerOptions): BoardWorker;
  admit(by?: Board, labels?: Record<string, string>): ReturnType<typeof admitBuildTask>;
  taskOf(id: string): Promise<MessageView["task"]>;
  settled(id: string, state: string): Promise<MessageView["task"]>;
  workerReplies(id: string): Promise<MessageView[]>;
  stored(id: string): Promise<MessageView[]>;
  records(id: string, kind: string): Promise<Record<string, unknown>[]>;
  recordKinds(id: string): Promise<(string | undefined)[]>;
  close(): Promise<void>;
}

export async function startBuildBoard(): Promise<BuildBoard> {
  const local: LocalBoard = await startLocalBoard(BUILD_CHANNEL);
  const worker = (await local.workerProcess()).board;
  const workers: BoardWorker[] = [];
  const defaults = {
    board: worker,
    channel: BUILD_CHANNEL,
    trustedProducer: local.trustedProducer,
    type: buildTaskType(),
    retryDelayMs: 0,
    log: process.env.DEBUG_WORKER ? (line: string) => console.log(line) : () => {},
  };
  const track = (started: BoardWorker) => {
    workers.push(started);
    return started;
  };
  const taskOf = async (id: string) => (await local.producer.thread(id)).message.task;
  const workerReplies = async (id: string) =>
    (await local.producer.thread(id)).replies.filter(
      (reply) => reply.by.actor === local.workerActor,
    );
  return {
    producer: local.producer,
    outsider: local.outsider,
    worker,
    workerActor: local.workerActor,
    workerProcess: (key) => local.workerProcess(key),
    intercept: (fault) => local.intercept(fault),
    start: (run, options = {}) => track(startBoardWorker({ ...defaults, run, ...options })),
    startAgent: (run, options = {}) => track(startAgentWorker({ ...defaults, run, ...options })),
    admit: (by = local.producer, labels = {}) => admitBuildTask(by, { labels }),
    taskOf,
    settled: (id, state) =>
      until(
        () => taskOf(id),
        (task) => task?.state === state,
      ),
    workerReplies,
    stored: async (id) => storedResults(await workerReplies(id)),
    records: async (id, kind) => recordsIn(await workerReplies(id), kind),
    recordKinds: async (id) =>
      (await workerReplies(id)).map((reply) => /```([a-z-]+)\n[^`]*```$/.exec(reply.text)?.[1]),
    async close() {
      local.intercept(null);
      for (const started of workers) await started.stop();
      await local.close();
    },
  };
}
