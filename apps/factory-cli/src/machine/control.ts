import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AgentIntent, INTENT_FILE } from "@access-guild/contracts/agent-control";
import type { Agent } from "./agents.ts";
import { ensurePrivateDir } from "./state.ts";

export function intentFile(stateDir: string, agent: Agent): string {
  return join(stateDir, agent.controlDir, INTENT_FILE);
}

export function writeIntent(
  stateDir: string,
  agent: Agent,
  intent: Omit<AgentIntent, "at">,
): AgentIntent {
  ensurePrivateDir(join(stateDir, dirname(agent.controlDir)));
  ensurePrivateDir(join(stateDir, agent.controlDir));
  const written: AgentIntent = { ...intent, at: new Date().toISOString() };
  const path = intentFile(stateDir, agent);
  writeFileSync(`${path}.next`, `${JSON.stringify(written)}\n`, { mode: 0o600 });
  renameSync(`${path}.next`, path);
  return written;
}
