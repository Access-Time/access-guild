import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentIntent,
  type AgentState,
  type AgentStatus,
  agentIntent,
  CONTAINER_CONTROL_DIR,
  CONTAINER_STATE_FILE,
  INTENT_FILE,
  RUNNING_INTENT,
} from "@access-guild/contracts/agent-control";

export interface AgentRun {
  ready: Promise<void>;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

export type AgentCheck = () => string | null | Promise<string | null>;

export interface AgentLifecycleOptions {
  checks: readonly AgentCheck[];
  start: (onHalt: (reason: string) => void) => AgentRun | null;
  controlDir?: string;
  stateFile?: string;
  pollMs?: number;
  log?: (line: string) => void;
}

export interface AgentLifecycle {
  status(): AgentStatus;
  settled(): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_POLL_MS = 2_000;

export function startAgentLifecycle(options: AgentLifecycleOptions): AgentLifecycle {
  const intentFile = join(options.controlDir ?? CONTAINER_CONTROL_DIR, INTENT_FILE);
  const stateFile = options.stateFile ?? CONTAINER_STATE_FILE;
  const log = options.log ?? ((line: string) => console.log(`[lifecycle] ${line}`));
  let run: AgentRun | null = null;
  let ready = false;
  let draining: { run: AgentRun; intentAt: string } | null = null;
  let unstopped: AgentRun | null = null;
  let status: AgentStatus;
  let applied: string | null = null;
  let turn: Promise<void> = Promise.resolve();
  let stopped = false;

  const enter = (state: AgentState, intentAt: string, problems: string[] = []) => {
    status = { state, since: new Date().toISOString(), intentAt, problems };
    log(`${state}${problems.length > 0 ? `: ${problems.join("; ")}` : ""}`);
    const temporary = `${stateFile}.next`;
    try {
      writeFileSync(temporary, `${JSON.stringify(status)}\n`);
      renameSync(temporary, stateFile);
    } catch (error) {
      log(`cannot record ${state} in ${stateFile}: ${describe(error)}`);
    }
  };

  const queue = (step: () => Promise<void>): Promise<void> => {
    turn = turn.then(step).catch((error: unknown) => {
      log(`lifecycle step failed: ${describe(error)}`);
    });
    return turn;
  };

  const readIntent = (): { intent: AgentIntent; problem?: string } => {
    let text: string;
    try {
      text = readFileSync(intentFile, "utf8");
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return { intent: RUNNING_INTENT };
      return {
        intent: { intent: "paused", held: "finish", at: "" },
        problem: `${intentFile} cannot be read (${code}); paused until it is readable`,
      };
    }
    const parsed = agentIntent.safeParse(safeJson(text));
    if (parsed.success) return { intent: parsed.data };
    return {
      intent: { intent: "paused", held: "finish", at: text.slice(0, 64) },
      problem: `${intentFile} is not a valid intent; paused until \`pnpm factory resume\``,
    };
  };

  const stopRun = async (current: AgentRun): Promise<string[]> => {
    try {
      await current.stop();
      return [];
    } catch (error) {
      unstopped = current;
      return [`stopping the work failed: ${describe(error)}`];
    }
  };

  const endDrain = async (problems: string[]) => {
    if (!draining) return;
    const { run: drained, intentAt } = draining;
    draining = null;
    enter("paused", intentAt, [...problems, ...(await stopRun(drained))]);
  };

  const finishDrain = (drained: AgentRun, failure: string | null) => {
    queue(async () => {
      if (stopped || draining?.run !== drained) return;
      if (failure) return endDrain([`draining the work failed: ${failure}`]);
      draining = null;
      applied = null;
    });
    void reconcile();
  };

  const drainInBackground = (current: AgentRun, intentAt: string) => {
    draining = { run: current, intentAt };
    current.drain().then(
      () => finishDrain(current, null),
      (error: unknown) => finishDrain(current, describe(error)),
    );
  };

  const haltRun = (halted: () => AgentRun | null, reason: string) => {
    queue(async () => {
      const current = halted();
      if (stopped || !current) return;
      if (draining?.run === current) return endDrain([reason]);
      if (run !== current) return;
      run = null;
      enter("blocked", status.intentAt, [reason, ...(await stopRun(current))]);
    });
  };

  const becomeReady = (current: AgentRun) => {
    queue(async () => {
      if (stopped || run !== current || ready) return;
      ready = true;
      enter("running", status.intentAt);
    });
  };

  const startRun = (): AgentRun | null => {
    const started: AgentRun | null = options.start((reason) => haltRun(() => started, reason));
    started?.ready.then(
      () => becomeReady(started),
      (error: unknown) => haltRun(() => started, `starting the work failed: ${describe(error)}`),
    );
    return started;
  };

  const apply = async (intent: AgentIntent, problem?: string) => {
    if (intent.intent === "running") {
      if (run) return enter(ready ? "running" : "starting", intent.at);
      if (unstopped) {
        const leftover = unstopped;
        unstopped = null;
        const failed = await stopRun(leftover);
        if (failed.length > 0) return enter("blocked", intent.at, failed);
      }
      const problems: string[] = [];
      for (const check of options.checks) {
        const found = await check();
        if (found) problems.push(found);
      }
      if (problems.length > 0) return enter("blocked", intent.at, problems);
      ready = false;
      run = startRun();
      return enter(run ? "starting" : "off", intent.at);
    }
    const problems = problem ? [problem] : [];
    if (draining) {
      const current = draining.run;
      draining = null;
      return enter("paused", intent.at, [...problems, ...(await stopRun(current))]);
    }
    if (!run) return enter("paused", intent.at, problems);
    const current = run;
    run = null;
    enter("draining", intent.at);
    if (intent.held === "finish") return drainInBackground(current, intent.at);
    enter("paused", intent.at, [...problems, ...(await stopRun(current))]);
  };

  const reconcile = (): Promise<void> =>
    queue(async () => {
      if (stopped) return;
      const { intent, problem } = readIntent();
      if (draining && !releasesHeldTask(intent)) return;
      const key = JSON.stringify([intent, problem]);
      if (key === applied) return;
      applied = key;
      try {
        await apply(intent, problem);
      } catch (error) {
        enter("blocked", intent.at, [describe(error)]);
      }
    });

  enter("starting", "");
  void reconcile();
  const timer = setInterval(reconcile, options.pollMs ?? DEFAULT_POLL_MS);

  return {
    status: () => status,
    async settled() {
      let seen: Promise<void>;
      do {
        seen = turn;
        await seen;
      } while (seen !== turn);
    },
    async stop() {
      clearInterval(timer);
      stopped = true;
      await turn;
      const leftovers = [run, draining?.run, unstopped].filter(
        (current): current is AgentRun => current !== null && current !== undefined,
      );
      run = null;
      draining = null;
      unstopped = null;
      const problems: string[] = [];
      for (const current of leftovers) problems.push(...(await stopRun(current)));
      unstopped = null;
      enter("stopped", status.intentAt, problems);
    },
  };
}

function releasesHeldTask(intent: AgentIntent): boolean {
  return intent.intent === "paused" && intent.held === "release";
}

function errorCode(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string")
    return error.code;
  return "unknown error";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
