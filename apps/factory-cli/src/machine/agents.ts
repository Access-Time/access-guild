import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-pairing";

interface AgentSpec {
  defaultModel: string;
  defaultPort: string;
  workspacePackages: readonly string[];
}

const SPECS: Record<AgentRole, AgentSpec> = {
  reviewer: {
    defaultModel: "gpt-6.2-sol",
    defaultPort: "3002",
    workspacePackages: ["contracts", "agent-runtime", "repository-snapshot", "board-worker"],
  },
};

export interface Agent extends AgentSpec {
  role: AgentRole;
  service: string;
  image: string;
  dockerfile: string;
  eveKeyFile: string;
  controlDir: string;
  modelSetting: string;
  portSetting: string;
}

function agentFor(role: AgentRole): Agent {
  const setting = role.toUpperCase();
  return {
    ...SPECS[role],
    role,
    service: role,
    image: `access-guild/${role}:local`,
    dockerfile: `agents/${role}/Dockerfile`,
    eveKeyFile: `${role}/eve-key`,
    controlDir: `${role}/control`,
    modelSetting: `${setting}_MODEL`,
    portSetting: `${setting}_PORT`,
  };
}

export const AGENTS: readonly Agent[] = AGENT_ROLES.map(agentFor);

export function agentOf(role: AgentRole): Agent {
  const agent = AGENTS.find((candidate) => candidate.role === role);
  if (!agent) throw new Error(`No agent definition for role ${role}.`);
  return agent;
}
