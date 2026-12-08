import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import type { RunAttempt } from "../src/board/attempt.ts";
import type { BoardClient } from "../src/board/board-client.ts";
import {
  type BoardWorker,
  type BoardWorkerOptions,
  startBoardWorker,
} from "../src/board/board-worker.ts";
import { type BoardFake, startBoardFake } from "./board-fake.ts";
import { type ExplainOutput, type ExplainSubject, explainTaskType } from "./explain-task.ts";

export type ExplainWorkerOptions = Partial<
  BoardWorkerOptions<TaskRequest, ExplainSubject, ExplainOutput, WalkthroughReport>
>;

export interface FakeWorkers {
  fake: BoardFake;
  machineKey: string;
  board: BoardClient;
  logs: string[];
  start(run: RunAttempt<TaskRequest, ExplainOutput>, options?: ExplainWorkerOptions): BoardWorker;
  close(): Promise<void>;
}

export function startFakeWorkers(role: AgentRole = "explainer"): FakeWorkers {
  const fake = startBoardFake();
  const machineKey = fake.machineKey(`${role}-machine`, role);
  const board = fake.client(machineKey);
  const logs: string[] = [];
  const workers: BoardWorker[] = [];
  return {
    fake,
    machineKey,
    board,
    logs,
    start(run, options = {}) {
      const worker = startBoardWorker({
        board,
        type: explainTaskType(),
        run,
        retryDelayMs: 0,
        log: (line) => {
          logs.push(line);
          if (process.env.DEBUG_WORKER) console.log(line);
        },
        ...options,
      });
      workers.push(worker);
      return worker;
    },
    async close() {
      for (const worker of workers) await worker.stop();
      fake.close();
    },
  };
}
