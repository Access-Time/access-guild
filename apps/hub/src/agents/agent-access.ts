import { type AgentRole, type TaskKind, taskKindOf } from "@access-guild/contracts/agent-roles";
import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import { refuse } from "../board/refusal.ts";
import { machineKeyHash } from "./machine-key.ts";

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
  // Operators cannot tell from the dashboard which key a refused agent sent. Log it so a refused
  // call can be matched to the machine key file it came from.
  console.log(
    `[agent-access] key=${machineKey} hash=${keyHash} agent=${agent?._id ?? "none"} status=${agent?.status ?? "unknown"}`,
  );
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
