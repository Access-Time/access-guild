import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import type { TaskKind } from "../../convex/schema.ts";
import { refuse } from "../board/refusal.ts";
import { machineKeyHash } from "./machine-key.ts";

const ROLE_TASK_KINDS: Record<AgentRole, TaskKind> = { reviewer: "review", explainer: "explain" };

export function taskKindOf(role: AgentRole): TaskKind {
  return ROLE_TASK_KINDS[role];
}

export type AgentIdentity = { id: Id<"agents">; machine: string; role: AgentRole };

export async function checkAgentAccess(
  db: DatabaseReader,
  machineKey: string,
): Promise<AgentIdentity> {
  if (machineKey === "") refuse("key-refused", "no machine key");
  const keyHash = await machineKeyHash(machineKey);
  const agent = await db
    .query("agents")
    .withIndex("by_keyHash", (q) => q.eq("keyHash", keyHash))
    .unique();
  if (agent === null) refuse("key-refused", "unknown machine key");
  if (agent.status === "revoked") refuse("key-refused", "machine key revoked");
  return { id: agent._id, machine: agent.machine, role: agent.role };
}

export async function recordAgentAccess(
  db: DatabaseWriter,
  machineKey: string,
  now: number,
): Promise<AgentIdentity> {
  const agent = await checkAgentAccess(db, machineKey);
  await db.patch(agent.id, { seenAt: now });
  return agent;
}

export function checkTaskRole(agent: AgentIdentity, kind: TaskKind): void {
  if (taskKindOf(agent.role) === kind) return;
  refuse("role-refused", `the ${agent.role} role does not work ${kind} tasks`);
}
