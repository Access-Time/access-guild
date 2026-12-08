import { type AgentRole, machineName } from "@access-guild/contracts/agent-roles";
import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import { releaseRevokedClaims } from "../board/release.ts";

export async function registerMachineKey(
  db: DatabaseWriter,
  input: { machine: string; role: AgentRole; keyHash: string; now: number },
): Promise<Id<"agents">> {
  const name = machineName.safeParse(input.machine);
  if (!name.success) {
    throw new Error(`"${input.machine}" is not a machine name: ${name.error.issues[0]?.message}.`);
  }
  return db.insert("agents", {
    machine: input.machine,
    role: input.role,
    keyHash: input.keyHash,
    status: "active",
    createdAt: input.now,
  });
}

export async function revokeMachineKey(
  db: DatabaseWriter,
  agentId: Id<"agents">,
  now: number,
): Promise<void> {
  const agent = await db.get(agentId);
  if (agent === null) throw new Error(`No machine key ${agentId}.`);
  if (agent.status === "revoked") return;
  await db.patch(agentId, { status: "revoked" });
  await releaseRevokedClaims(db, agent, now);
}

export async function listMachineKeys(db: DatabaseReader) {
  const agents = await db.query("agents").collect();
  return agents.map(({ _id, machine, role, status, createdAt, seenAt }) => ({
    agent: _id,
    machine,
    role,
    status,
    createdAt,
    ...(seenAt === undefined ? {} : { seenAt }),
  }));
}
