import { z } from "zod";

export const ROLE_TASK_KINDS = {
  reviewer: "review",
  explainer: "explain",
} as const;

export type AgentRole = keyof typeof ROLE_TASK_KINDS;
export type TaskKind = (typeof ROLE_TASK_KINDS)[AgentRole];

function nonEmpty<T>(items: readonly T[]): readonly [T, ...T[]] {
  const [first, ...rest] = items;
  if (first === undefined) throw new Error("Register at least one agent role.");
  return [first, ...rest];
}

export const AGENT_ROLES = nonEmpty(Object.keys(ROLE_TASK_KINDS) as AgentRole[]);
export const TASK_KINDS = nonEmpty(AGENT_ROLES.map(taskKindOf));

export const agentRole = z.enum(AGENT_ROLES);

export function taskKindOf(role: AgentRole): TaskKind {
  return ROLE_TASK_KINDS[role];
}

export function agentRoleOf(kind: TaskKind): AgentRole {
  const role = AGENT_ROLES.find((each) => ROLE_TASK_KINDS[each] === kind);
  if (role === undefined) throw new Error(`No agent role works ${kind} tasks.`);
  return role;
}

export const MACHINE_KEY_FORMAT = /^agm_[A-Za-z0-9_-]{43}$/;

export const machineName = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
    "a machine name is 1 to 40 lowercase letters, digits and inner hyphens",
  );
