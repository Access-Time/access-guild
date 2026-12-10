import {
  type AgentLifecycle,
  type AgentLifecycleOptions,
  startAgentLifecycle,
} from "@access-guild/agent-runtime/agent-lifecycle";
import type { EveSessions } from "@access-guild/agent-runtime/eve-session";
import type { ReadEntry } from "@access-guild/agent-runtime/read-log";
import { writableDirProblem } from "@access-guild/agent-runtime/writable-dir";
import { type AgentRole, taskKindOf } from "@access-guild/contracts/agent-roles";
import type { z } from "zod";
import {
  type AgentAccess,
  type BoardRuntimeOptions,
  type ConnectBoard,
  startBoardRuntime,
} from "./agent/board-runtime.ts";
import { AnalysisError, checkedSession } from "./agent/checked-session.ts";
import { startWorkspaceSweeps } from "./agent/workspace-sweep.ts";
import type { AttemptInput, RunAttempt } from "./board/attempt.ts";
import type { CompletionSummary } from "./board/board-client.ts";
import type { Binding, Subject, TaskType } from "./board/task-type.ts";

export interface AgentTask<Request, S extends Subject>
  extends Pick<
    TaskType<Request, S, unknown, unknown>,
    "names" | "parseRequest" | "subject" | "describe"
  > {
  deadline: { setting: string; minutes: number };
}

export interface OpenWorkspace<Request, Facts> {
  prepare(input: AttemptInput<Request>): Promise<Facts>;
  reads(attemptId: string): Promise<ReadEntry[]>;
}

export interface AgentWorkspace<Request, Facts> {
  dir(env: NodeJS.ProcessEnv): string | null;
  open(env: NodeJS.ProcessEnv, access: AgentAccess): OpenWorkspace<Request, Facts>;
  sweep?(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string>;
}

export class WorkspaceUnavailable extends Error {
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.name = "WorkspaceUnavailable";
    this.reason = reason;
  }
}

export interface AttemptContext<Request, Facts> {
  input: AttemptInput<Request>;
  facts: Facts;
  reads: ReadEntry[];
}

export interface ResultContext<Request, Facts> extends AttemptContext<Request, Facts> {
  sessions: string[];
}

export interface AgentContract<S extends Subject, Fields, Result extends { binding: Binding<S> }> {
  bind(fields: Fields, binding: Binding<S>): Result;
  outcome?(result: Result): string;
  completion(result: Result): CompletionSummary;
}

export interface AgentWorkerParts<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
> {
  role: AgentRole;
  task: AgentTask<Request, S>;
  brief(facts: Facts, input: AttemptInput<Request>): string;
  output: z.ZodType<Output>;
  check?(output: Output, context: AttemptContext<Request, Facts>): string[] | Promise<string[]>;
  result(output: Output, context: ResultContext<Request, Facts>): Fields;
  unavailable?(reason: string, input: AttemptInput<Request>): Fields;
  /** Answers the task without a model session when the prepared facts rule one out. */
  refuse?(facts: Facts, input: AttemptInput<Request>): Fields | undefined;
  contract: AgentContract<S, Fields, Result>;
}

export interface AgentWorker<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
> extends AgentWorkerParts<Request, S, Facts, Output, Fields, Result> {
  workspace: AgentWorkspace<Request, Facts>;
}

export function noWorkspace<Request>(): AgentWorkspace<Request, undefined> {
  return {
    dir: () => null,
    open: () => ({ prepare: async () => undefined, reads: async () => [] }),
  };
}

export function defineAgentWorker<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  definition: AgentWorker<Request, S, Facts, Output, Fields, Result>,
): AgentWorker<Request, S, Facts, Output, Fields, Result>;
export function defineAgentWorker<
  Request,
  S extends Subject,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  definition: AgentWorkerParts<Request, S, undefined, Output, Fields, Result>,
): AgentWorker<Request, S, undefined, Output, Fields, Result>;
export function defineAgentWorker<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  definition:
    | AgentWorker<Request, S, Facts, Output, Fields, Result>
    | AgentWorkerParts<Request, S, undefined, Output, Fields, Result>,
):
  | AgentWorker<Request, S, Facts, Output, Fields, Result>
  | AgentWorker<Request, S, undefined, Output, Fields, Result> {
  if ("workspace" in definition) return definition;
  return { ...definition, workspace: noWorkspace() };
}

export function agentTaskType<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  worker: AgentWorker<Request, S, Facts, Output, Fields, Result>,
): TaskType<Request, S, Fields, Result> {
  const { task, contract } = worker;
  return {
    kind: taskKindOf(worker.role),
    names: task.names,
    parseRequest: task.parseRequest,
    subject: task.subject,
    describe: task.describe,
    bind: contract.bind,
    outcome: contract.outcome ?? (() => task.names.worked),
    completion: contract.completion,
  };
}

export interface AgentAttemptOptions<Request, Facts> {
  sessions: EveSessions;
  workspace: OpenWorkspace<Request, Facts>;
}

export function agentAttempt<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  worker: AgentWorker<Request, S, Facts, Output, Fields, Result>,
  { sessions, workspace }: AgentAttemptOptions<Request, Facts>,
): RunAttempt<Request, Fields> {
  return async (input) => {
    let facts: Facts;
    try {
      facts = await workspace.prepare(input);
    } catch (error) {
      if (!(error instanceof WorkspaceUnavailable)) throw error;
      if (worker.unavailable) return worker.unavailable(error.reason, input);
      throw new AnalysisError("access-refused", error.message);
    }
    const refused = worker.refuse?.(facts, input);
    if (refused) return refused;
    const binding: Binding<S> = {
      ...worker.task.subject(input.taskId, input.request),
      attemptId: input.attemptId,
    };
    const context = async (): Promise<AttemptContext<Request, Facts>> => ({
      input,
      facts,
      reads: await workspace.reads(input.attemptId),
    });
    return checkedSession({
      sessions,
      input,
      brief: worker.brief(facts, input),
      resultName: worker.task.names.result,
      output: worker.output,
      check: async (output) => (worker.check ? worker.check(output, await context()) : []),
      result: async (output, sessionId) => {
        const attempt = await context();
        return worker.result(output, {
          ...attempt,
          sessions: sessionsOf(sessionId, attempt.reads),
        });
      },
      bind: (fields) => worker.contract.bind(fields, binding),
    });
  };
}

function sessionsOf(sessionId: string, reads: ReadEntry[]): string[] {
  const others = reads.flatMap((read) =>
    read.sessionId && read.sessionId !== sessionId ? [read.sessionId] : [],
  );
  return [sessionId, ...new Set(others)];
}

export function agentRuntime<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  worker: AgentWorker<Request, S, Facts, Output, Fields, Result>,
  env: NodeJS.ProcessEnv,
): BoardRuntimeOptions<Request, S, Fields, Result> {
  const { setting, minutes } = worker.task.deadline;
  return {
    role: worker.role,
    deadline: { setting, defaultMinutes: minutes },
    type: agentTaskType(worker),
    analysis: (sessions, access) =>
      agentAttempt(worker, { sessions, workspace: worker.workspace.open(env, access) }),
  };
}

export function startAgentWorkerLifecycle<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(
  worker: AgentWorker<Request, S, Facts, Output, Fields, Result>,
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<AgentLifecycleOptions, "checks" | "start"> & { connect?: ConnectBoard } = {},
): AgentLifecycle {
  const { connect, ...lifecycleOptions } = options;
  const { workspace } = worker;
  const dir = workspace.dir(env);
  const sweep = workspace.sweep?.bind(workspace);
  const sweeps = sweep
    ? startWorkspaceSweeps((signal) => sweep(env, signal), options.log ? { log: options.log } : {})
    : null;
  const runtime = agentRuntime(worker, env);
  const lifecycle = startAgentLifecycle({
    ...lifecycleOptions,
    checks: dir === null ? [] : [() => writableDirProblem(dir)],
    start: (onHalt) => startBoardRuntime(env, connect ? { ...runtime, connect } : runtime, onHalt),
  });
  return {
    ...lifecycle,
    async stop() {
      await sweeps?.stop();
      await lifecycle.stop();
    },
  };
}

export function agentWorkerInstrumentation<
  Request,
  S extends Subject,
  Facts,
  Output,
  Fields,
  Result extends { binding: Binding<S> },
>(worker: AgentWorker<Request, S, Facts, Output, Fields, Result>) {
  let lifecycle: AgentLifecycle | null = null;
  return {
    tracePolicy: (): { emit: false } => ({ emit: false }),
    setup: () => {
      lifecycle = startAgentWorkerLifecycle(worker);
    },
    shutdown: async () => {
      await lifecycle?.stop();
    },
  };
}
