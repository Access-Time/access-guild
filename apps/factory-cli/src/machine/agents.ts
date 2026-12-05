import { DEFAULT_MODEL } from "@access-guild/agent-runtime/model-api";
import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-pairing";

interface AgentSpec {
  defaultModel: string;
  defaultPort: string;
  workspacePackages: readonly string[];
}

const WORKSPACE_PACKAGES = ["contracts", "agent-runtime", "agent-worker", "repository"];

const SPECS: Record<AgentRole, AgentSpec> = {
  reviewer: {
    defaultModel: DEFAULT_MODEL,
    defaultPort: "3002",
    workspacePackages: WORKSPACE_PACKAGES,
  },
  explainer: {
    defaultModel: DEFAULT_MODEL,
    defaultPort: "3003",
    workspacePackages: WORKSPACE_PACKAGES,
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
