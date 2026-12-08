import { resolve } from "node:path";
import { dockerClient } from "../docker/client.ts";
import { AGENTS, type Agent } from "../machine/agents.ts";
import { type ComposeSettings, hasMachineKey, loadComposeSettings } from "../machine/state.ts";
import { agentRunning, startAgents } from "../runtime/agent-container.ts";
import { allReady, startReport } from "../runtime/agent-report.ts";
import { verify } from "../verify/verify.ts";

export const ROOT = resolve(import.meta.dirname, "../../../..");
export const ENV_FILE = resolve(ROOT, ".env");
export const docker = dockerClient(ROOT);

export const EXIT_CODE = { passed: 0, failed: 1, usageError: 2 } as const;

export function reportOutcome(passed: boolean): void {
  process.exitCode = passed ? EXIT_CODE.passed : EXIT_CODE.failed;
}

export function settings(): ComposeSettings {
  return loadComposeSettings(ENV_FILE);
}

export function anyAgentRunning(): boolean {
  return AGENTS.some((agent) => agentRunning(docker, agent));
}

export async function startAllAgents(options: { recreate?: boolean } = {}): Promise<boolean> {
  const outcomes = await startAgents(docker, settings(), options);
  for (const outcome of outcomes) console.log(startReport(outcome));
  return allReady(outcomes);
}

export function keyedAgents(current: ComposeSettings = settings()): Agent[] {
  return AGENTS.filter((agent) => hasMachineKey(current.FACTORY_STATE_DIR, agent.role));
}

export function verifyKeyedAgents(): Promise<boolean> {
  const current = settings();
  return verify(docker, current, { agents: keyedAgents(current), say: console.log });
}
