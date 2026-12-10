import { contextWindowSetting, DEFAULT_MODEL } from "@access-guild/agent-runtime/model-api";
import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-roles";

export interface WorkspacePackage {
  dir: string;
  sources: string;
}

export interface Agent {
  role: AgentRole;
  service: string;
  image: string;
  dockerfile: string;
  eveKeyFile: string;
  machineKeyFile: string;
  controlDir: string;
  modelSetting: string;
  defaultModel: string;
  contextWindowSetting: string;
  workspacePackages: readonly WorkspacePackage[];
}

const WORKSPACE_PACKAGES: readonly WorkspacePackage[] = [
  ...["contracts", "agent-runtime", "agent-worker", "repository"].map((name) => ({
    dir: `packages/${name}`,
    sources: "src",
  })),
  { dir: "apps/hub", sources: "convex/_generated" },
];

function agentFor(role: AgentRole): Agent {
  const setting = role.toUpperCase();
  return {
    role,
    service: role,
    image: `access-guild/${role}:local`,
    dockerfile: `agents/${role}/Dockerfile`,
    eveKeyFile: `${role}/eve-key`,
    machineKeyFile: `${role}/machine-key`,
    controlDir: `${role}/control`,
    modelSetting: `${setting}_MODEL`,
    defaultModel: DEFAULT_MODEL,
    contextWindowSetting: contextWindowSetting(role),
    workspacePackages: WORKSPACE_PACKAGES,
  };
}

export const AGENTS: readonly Agent[] = AGENT_ROLES.map(agentFor);

export function agentOf(role: AgentRole): Agent {
  const agent = AGENTS.find((candidate) => candidate.role === role);
  if (!agent) throw new Error(`No agent definition for role ${role}.`);
  return agent;
}
