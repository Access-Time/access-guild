import {
  AGENT_ROLES,
  type AgentRole,
  machineName as machineNameRule,
} from "@access-guild/contracts/agent-roles";
import { InvalidArgumentError, Option } from "@commander-js/extra-typings";

export function positiveInt(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError("Use a positive whole number.");
  return Number(value);
}

export function machineName(value: string): string {
  if (!machineNameRule.safeParse(value).success) {
    throw new InvalidArgumentError(
      `"${value}" is not a machine name: use 1 to 40 lowercase letters, digits and inner hyphens.`,
    );
  }
  return value;
}

export function agentRoles(value: string): AgentRole[] {
  const roles = [...new Set(value.split(",").map((role) => role.trim()))];
  const known: readonly string[] = AGENT_ROLES;
  for (const role of roles) {
    if (!known.includes(role)) {
      throw new InvalidArgumentError(
        `Unknown agent role "${role}"; roles are ${AGENT_ROLES.join(", ")}.`,
      );
    }
  }
  return roles.filter((role): role is AgentRole => known.includes(role));
}

export function agentRole(value: string): AgentRole {
  const [role] = agentRoles(value);
  if (role === undefined || value.includes(",")) {
    throw new InvalidArgumentError(`Name one agent role: ${AGENT_ROLES.join(", ")}.`);
  }
  return role;
}

export function perAgentValue(
  value: string,
  previous: Partial<Record<AgentRole, string>> = {},
): Partial<Record<AgentRole, string>> {
  const match = /^([a-z-]+)=(\S+)$/.exec(value);
  if (!match?.[1] || !match[2]) {
    throw new InvalidArgumentError("Use <role>=<value>, such as reviewer=gpt-6.2-sol.");
  }
  return { ...previous, [agentRole(match[1])]: match[2] };
}

export const channelOption = () =>
  new Option("--channel <name>", "Board review channel").default("review");

export const secondsOption = <Flags extends `--${string} <seconds>`>(
  flags: Flags,
  description: string,
  seconds: number,
) => new Option(flags, description).argParser(positiveInt).default(seconds);

export const bridgeUrlOption = () =>
  new Option("--url <url>", "the bridge's URL; default: BRIDGE_URL in .env");

export const adminSecretFileOption = () =>
  new Option(
    "--admin-secret-file <path>",
    "your copy of the bridge's AGENT_ADMIN_SECRET; default: ~/.access-guild/admin-secret",
  );
