import type { AgentIntent, AgentStatus } from "@access-guild/contracts/agent-control";
import type { DockerClient } from "../docker/client.ts";
import type { Agent } from "../machine/agents.ts";
import { writeIntent } from "../machine/control.ts";
import {
  type AgentObservation,
  observeAgent,
  type StatusWait,
  waitForStatus,
} from "./agent-container.ts";

export type ControlOutcome =
  | { agent: Agent; kind: "applies-at-start" }
  | { agent: Agent; kind: "no-lifecycle" }
  | { agent: Agent; kind: "reached"; status: AgentStatus }
  | { agent: Agent; kind: "blocked"; status: AgentStatus }
  | { agent: Agent; kind: "stopped-while-waiting"; last: AgentStatus | undefined }
  | { agent: Agent; kind: "timed-out"; last: AgentObservation; waitedMs: number };

export interface PauseOptions extends StatusWait {
  release: boolean;
}

const DEFAULT_CONTROL_WAIT_MS = 60_000;

export async function pauseAgents(
  docker: DockerClient,
  stateDir: string,
  agents: readonly Agent[],
  options: PauseOptions,
): Promise<ControlOutcome[]> {
  const held = options.release ? "release" : "finish";
  return applyIntent(
    docker,
    stateDir,
    agents,
    { intent: "paused", held },
    options,
    (status, at) =>
      status.intentAt === at && (status.state === "paused" || status.state === "blocked"),
  );
}

export async function resumeAgents(
  docker: DockerClient,
  stateDir: string,
  agents: readonly Agent[],
  wait: StatusWait = {},
): Promise<ControlOutcome[]> {
  return applyIntent(
    docker,
    stateDir,
    agents,
    { intent: "running", held: "finish" },
    wait,
    (status, at) =>
      status.state === "draining" || (status.intentAt === at && status.state !== "starting"),
  );
}

async function applyIntent(
  docker: DockerClient,
  stateDir: string,
  agents: readonly Agent[],
  intent: Omit<AgentIntent, "at">,
  wait: StatusWait,
  settled: (status: AgentStatus, at: string) => boolean,
): Promise<ControlOutcome[]> {
  const written = agents.map((agent) => ({ agent, at: writeIntent(stateDir, agent, intent).at }));
  const timeoutMs = wait.timeoutMs ?? DEFAULT_CONTROL_WAIT_MS;
  return Promise.all(
    written.map(async ({ agent, at }): Promise<ControlOutcome> => {
      if (observeAgent(docker, agent).kind === "stopped") {
        return { agent, kind: "applies-at-start" };
      }
      const result = await waitForStatus(docker, agent, (status) => settled(status, at), {
        ...wait,
        timeoutMs,
      });
      switch (result.kind) {
        case "stopped":
          return { agent, kind: "stopped-while-waiting", last: result.last };
        case "no-lifecycle":
          return { agent, kind: "no-lifecycle" };
        case "timed-out":
          return { agent, kind: "timed-out", last: result.last, waitedMs: timeoutMs };
        case "settled":
          return result.status.state === "blocked"
            ? { agent, kind: "blocked", status: result.status }
            : { agent, kind: "reached", status: result.status };
      }
    }),
  );
}
