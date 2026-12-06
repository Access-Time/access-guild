import {
  type AgentStatus,
  agentStatus,
  CONTAINER_STATE_FILE,
} from "@access-guild/contracts/agent-control";
import type { z } from "zod";
import type { DockerClient } from "../docker/client.ts";
import { DockerCommandFailed } from "../docker/process.ts";
import { AGENTS, type Agent } from "../machine/agents.ts";
import {
  agentModel,
  agentPort,
  type ComposeSettings,
  checkSecretAccess,
  currentHost,
  hasMachineKey,
  startableAgents,
} from "../machine/state.ts";
import { lifecycleReport, modelReport } from "./agent-report.ts";
import { EveClient } from "./eve-client.ts";

const COMPOSE_PROJECT = "access-guild-factory";
const MODEL_LABEL = "io.access-guild.model";
const MISSING_FILE = "No such file or directory";
const LIFECYCLE_GRACE_MS = 15_000;

export type AgentObservation =
  | { kind: "stopped" }
  | { kind: "no-lifecycle" }
  | { kind: "unknown"; reason: string }
  | { kind: "reporting"; status: AgentStatus };

export function agentUrl(settings: ComposeSettings, agent: Agent): string {
  return `http://127.0.0.1:${agentPort(settings, agent)}`;
}

export async function agentStatusReport(
  docker: DockerClient,
  settings: ComposeSettings,
  agent: Agent,
): Promise<string> {
  if (!hasMachineKey(settings.FACTORY_STATE_DIR, agent.role)) {
    return `${agent.role}: off (no machine key; run \`pnpm factory machine-key ${agent.role}\`)`;
  }
  const health = await new EveClient(agentUrl(settings, agent), undefined).health();
  const lifecycle = lifecycleReport(observeAgent(docker, agent));
  const model = modelReport(agentModel(settings, agent), runningModel(docker, agent));
  return `${agent.role} health: ${health ?? "unreachable"}; ${lifecycle}; ${model}`;
}

export function execNodeInAgent<T>(
  docker: DockerClient,
  agent: Agent,
  script: string,
  answer: z.ZodType<T>,
): T {
  const output = docker.compose.exec(agent.service, ["node", "--input-type=module", "-"], script);
  return answer.parse(JSON.parse(output));
}

export function runningContainer(docker: DockerClient, agent: Agent): string | undefined {
  return docker.compose.containerId(agent.service, { running: true });
}

export function agentRunning(docker: DockerClient, agent: Agent): boolean {
  return docker.containers.isServiceRunning(COMPOSE_PROJECT, agent.service);
}

export function runningModel(docker: DockerClient, agent: Agent): string | null | undefined {
  const id = runningContainer(docker, agent);
  if (!id) return undefined;
  return docker.containers.inspect(id).Config.Labels?.[MODEL_LABEL] ?? null;
}

export function observeAgent(
  docker: DockerClient,
  agent: Agent,
  now: number = Date.now(),
): AgentObservation {
  let id: string | undefined;
  try {
    id = runningContainer(docker, agent);
  } catch (error) {
    if (error instanceof DockerCommandFailed) return unknown(error.stderr);
    throw error;
  }
  if (!id) return { kind: "stopped" };
  const read = docker.compose.tryExec(agent.service, ["cat", CONTAINER_STATE_FILE]);
  if (read.ok) {
    const parsed = agentStatus.safeParse(parseJson(read.stdout));
    if (parsed.success) return { kind: "reporting", status: parsed.data };
    return unknown(`${CONTAINER_STATE_FILE} does not hold a valid lifecycle state`);
  }
  if (!read.stderr.includes(MISSING_FILE)) return unknown(read.stderr);
  const startedAt = containerStartedAt(docker, id);
  if (startedAt === undefined) return unknown("the container could not be inspected");
  if (now - startedAt < LIFECYCLE_GRACE_MS) {
    return unknown("the container started moments ago and has written no lifecycle state yet");
  }
  return { kind: "no-lifecycle" };
}

function containerStartedAt(docker: DockerClient, id: string): number | undefined {
  try {
    const startedAt = Date.parse(docker.containers.inspect(id).State.StartedAt);
    return Number.isNaN(startedAt) ? undefined : startedAt;
  } catch (error) {
    if (error instanceof DockerCommandFailed) return undefined;
    throw error;
  }
}

function unknown(stderr: string): AgentObservation {
  const reason = stderr.trim().split("\n")[0]?.slice(0, 200) || "docker gave no reason";
  return { kind: "unknown", reason };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface StatusWait {
  timeoutMs?: number;
  pollMs?: number;
}

export type StatusWaitResult =
  | { kind: "settled"; status: AgentStatus }
  | { kind: "stopped"; last: AgentStatus | undefined }
  | { kind: "no-lifecycle" }
  | { kind: "timed-out"; last: AgentObservation };

export async function waitForStatus(
  docker: DockerClient,
  agent: Agent,
  settled: (status: AgentStatus) => boolean,
  { timeoutMs = 60_000, pollMs = 1_000 }: StatusWait = {},
): Promise<StatusWaitResult> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: AgentStatus | undefined;
  for (;;) {
    const observed = observeAgent(docker, agent);
    if (observed.kind === "stopped") return { kind: "stopped", last: lastStatus };
    if (observed.kind === "no-lifecycle") return { kind: "no-lifecycle" };
    if (observed.kind === "reporting") {
      if (settled(observed.status)) return { kind: "settled", status: observed.status };
      lastStatus = observed.status;
    }
    if (Date.now() >= deadline) return { kind: "timed-out", last: observed };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export type StartOutcome =
  | { agent: Agent; kind: "ready"; status: AgentStatus; model: string; url: string }
  | { agent: Agent; kind: "blocked"; status: AgentStatus }
  | { agent: Agent; kind: "model-mismatch"; selected: string; running: string | null | undefined }
  | { agent: Agent; kind: "eve-not-ready"; url: string; waitedMs: number }
  | { agent: Agent; kind: "stopped-while-waiting"; last: AgentStatus | undefined }
  | { agent: Agent; kind: "no-lifecycle" }
  | { agent: Agent; kind: "timed-out"; last: AgentObservation; waitedMs: number };

export interface StartOptions {
  agents?: readonly Agent[];
  recreate?: boolean;
  readyMs?: number;
  status?: StatusWait;
}

const DEFAULT_READY_MS = 90_000;
const DEFAULT_START_STATUS_MS = 60_000;

export async function startAgents(
  docker: DockerClient,
  settings: ComposeSettings,
  options: StartOptions = {},
): Promise<StartOutcome[]> {
  const startable = new Set(startableAgents(settings).map((agent) => agent.role));
  const agents = (options.agents ?? AGENTS).filter((agent) => startable.has(agent.role));
  checkSecretAccess(settings, currentHost());
  await docker.compose.up({
    services: agents.map((agent) => agent.service),
    recreate: options.recreate ?? false,
  });
  const outcomes: StartOutcome[] = [];
  for (const agent of agents) {
    outcomes.push(await startedAgent(docker, settings, agent, options));
  }
  return outcomes;
}

async function startedAgent(
  docker: DockerClient,
  settings: ComposeSettings,
  agent: Agent,
  wait: StartOptions,
): Promise<StartOutcome> {
  const url = agentUrl(settings, agent);
  const readyMs = wait.readyMs ?? DEFAULT_READY_MS;
  if (!(await new EveClient(url, undefined).becomesReady(readyMs))) {
    return { agent, kind: "eve-not-ready", url, waitedMs: readyMs };
  }
  const selected = agentModel(settings, agent);
  const running = runningModel(docker, agent);
  if (running !== selected) return { agent, kind: "model-mismatch", selected, running };
  const statusWait = { timeoutMs: DEFAULT_START_STATUS_MS, ...wait.status };
  const result = await waitForStatus(
    docker,
    agent,
    (status) => status.state !== "starting" && status.state !== "stopped",
    statusWait,
  );
  if (result.kind === "stopped") return { agent, kind: "stopped-while-waiting", last: result.last };
  if (result.kind === "no-lifecycle") return { agent, kind: "no-lifecycle" };
  if (result.kind === "timed-out") {
    return { agent, kind: "timed-out", last: result.last, waitedMs: statusWait.timeoutMs };
  }
  if (result.status.state === "blocked") return { agent, kind: "blocked", status: result.status };
  return { agent, kind: "ready", status: result.status, model: selected, url };
}
