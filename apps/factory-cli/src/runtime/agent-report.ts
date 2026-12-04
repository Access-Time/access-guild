import type { AgentStatus } from "@access-guild/contracts/agent-control";
import type { Agent } from "../machine/agents.ts";
import type { AgentObservation, StartOutcome } from "./agent-container.ts";
import type { ControlOutcome } from "./agent-control.ts";

export type ControlCommand = "pause" | "resume";

export function controlSucceeded(outcomes: readonly ControlOutcome[]): boolean {
  return outcomes.every(
    (outcome) => outcome.kind === "applies-at-start" || outcome.kind === "reached",
  );
}

export function controlReport(outcome: ControlOutcome, command: ControlCommand): string {
  const { role } = outcome.agent;
  const appliesAtStart =
    command === "pause" ? "it starts paused" : "it starts working at `pnpm factory up`";
  switch (outcome.kind) {
    case "applies-at-start":
      return `${role} is not running; ${appliesAtStart}.`;
    case "no-lifecycle":
      return noLifecycle(outcome.agent, command);
    case "reached":
      return command === "pause"
        ? paused(outcome.agent, outcome.status)
        : resumed(outcome.agent, outcome.status);
    case "blocked":
      return `${role} is blocked: ${problemsOf(outcome.status)}. It claims no work.${fixHint(outcome.status, `pnpm factory ${command} --agent ${role}`)}`;
    case "stopped-while-waiting":
      return `${role} stopped before it reported the ${command} (last state: ${outcome.last?.state ?? "none"}); ${appliesAtStart}.`;
    case "timed-out":
      return `${role} did not report the ${command} within ${seconds(outcome.waitedMs)} (last: ${observationReport(outcome.last)}). The ${command} is kept; check \`pnpm factory status\`.`;
  }
}

function paused(agent: Agent, status: AgentStatus): string {
  if (status.problems.length === 0) return `${agent.role} paused.`;
  return `${agent.role} paused, with problems: ${problemsOf(status)}.`;
}

function resumed(agent: Agent, status: AgentStatus): string {
  if (status.state === "draining") {
    return `${agent.role} is still finishing its held task; it resumes when the task is done.`;
  }
  return `${agent.role} ${status.state}.`;
}

function noLifecycle(agent: Agent, command: ControlCommand): string {
  return `${agent.role} runs an image that reports no lifecycle state, so it cannot ${command} and still claims work. Run \`pnpm factory up\` to update it; the ${command} applies when it starts.`;
}

export function lifecycleReport(observation: AgentObservation): string {
  switch (observation.kind) {
    case "stopped":
      return "not running";
    case "no-lifecycle":
      return "running, but reports no lifecycle state";
    case "unknown":
      return `running, lifecycle state unknown (${observation.reason})`;
    case "reporting": {
      const { status } = observation;
      const problems = status.problems.length > 0 ? ` (${problemsOf(status)})` : "";
      return `${status.state} since ${status.since}${problems}`;
    }
  }
}

function observationReport(observation: AgentObservation): string {
  if (observation.kind === "reporting") {
    const { status } = observation;
    return status.problems.length > 0 ? `${status.state}: ${problemsOf(status)}` : status.state;
  }
  if (observation.kind === "unknown") return `lifecycle state unknown, ${observation.reason}`;
  return lifecycleReport(observation);
}

export function modelReport(selected: string, running: string | null | undefined): string {
  if (running === undefined) return `not running (selected model-api/${selected})`;
  if (running === null) {
    return "the running image predates the model label; run `pnpm factory up` to rebuild";
  }
  const mismatch =
    running === selected
      ? ""
      : `; .env selects model-api/${selected}, run \`pnpm factory up\` to rebuild`;
  return `model model-api/${running}${mismatch}`;
}

export function allReady(outcomes: readonly StartOutcome[]): boolean {
  return outcomes.every((outcome) => outcome.kind === "ready");
}

export function startReport(outcome: StartOutcome): string {
  const { role } = outcome.agent;
  switch (outcome.kind) {
    case "ready":
      return `${role} ${outcome.status.state} at ${outcome.url} (model model-api/${outcome.model}).`;
    case "blocked":
      return `The ${role} started but is blocked: ${problemsOf(outcome.status)}.${fixHint(outcome.status, `pnpm factory resume --agent ${role}`)}`;
    case "model-mismatch":
      return `The ${role} runs ${outcome.running ? `model-api/${outcome.running}` : "no labelled image"} but .env selects model-api/${outcome.selected}; check the build output and run \`pnpm factory up\` again.`;
    case "eve-not-ready":
      return `The ${role} at ${outcome.url} was not ready within ${seconds(outcome.waitedMs)}; check \`docker compose logs ${outcome.agent.service}\`.`;
    case "stopped-while-waiting":
      return `The ${role} stopped during its startup checks (last state: ${outcome.last?.state ?? "none"}); check \`docker compose logs ${outcome.agent.service}\`.`;
    case "no-lifecycle":
      return `The ${role} runs an image that reports no lifecycle state; check the build output and run \`pnpm factory up\` again.`;
    case "timed-out":
      return `The ${role} did not finish its startup checks within ${seconds(outcome.waitedMs)} (last: ${observationReport(outcome.last)}); check \`pnpm factory status\`.`;
  }
}

function problemsOf(status: AgentStatus): string {
  return status.problems.map((problem) => problem.replace(/\.+$/, "")).join("; ");
}

function fixHint(status: AgentStatus, command: string): string {
  const instructed = status.problems.some((problem) => problem.includes("`pnpm factory "));
  return instructed ? "" : ` Fix it, then run \`${command}\`.`;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}
