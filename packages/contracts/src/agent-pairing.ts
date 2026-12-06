import { createHash } from "node:crypto";
import { z } from "zod";
import { AGENT_ROLES, type AgentRole, agentRole, machineName } from "./agent-roles.ts";

export const AGENTS_ROUTE = "/api/agents";

export const PAIRING_CODE_TTL_S = 600;
export const SESSION_TTL_S = 900;
export const SIGNATURE_WINDOW_S = 120;

export const agentRoles = z
  .array(agentRole)
  .min(1)
  .max(AGENT_ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, "each role at most once");
export const agentPublicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const agentFingerprint = z.string().regex(/^[0-9a-f]{16}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const nonce = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const timestamp = z.number().int().positive();

export function agentKeyFingerprint(publicKey: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex")
    .slice(0, 16);
}

export const pairingCodeRequest = z.object({ name: machineName, roles: agentRoles }).strict();
export const pairingCodeResponse = z.object({
  code: z.string(),
  name: machineName,
  roles: agentRoles,
  expiresAt: z.string(),
});

export const pairRequest = z
  .object({ code: z.string().min(1).max(32), name: machineName, publicKey: agentPublicKey })
  .strict();

export const agentView = z.object({
  name: machineName,
  roles: agentRoles,
  fingerprint: agentFingerprint,
  pairedAt: z.string(),
  status: z.enum(["active", "revoked", "replaced", "rotated"]),
  lastSeen: z.string().optional(),
});
export type AgentView = z.infer<typeof agentView>;
export const pairResponse = agentView;

export const sessionRequest = z
  .object({ fingerprint: agentFingerprint, role: agentRole, timestamp, nonce, signature })
  .strict();
export const sessionResponse = z.object({
  token: z.string(),
  expiresAt: z.string(),
  name: machineName,
  role: agentRole,
  fingerprint: agentFingerprint,
});
export type SessionResponse = z.infer<typeof sessionResponse>;

export const rotateRequest = z
  .object({
    fingerprint: agentFingerprint,
    publicKey: agentPublicKey,
    timestamp,
    nonce,
    signature,
    proof: signature,
  })
  .strict();

export const agentsResponse = z.object({ agents: z.array(agentView) });

export const revokeRequest = z.object({ name: machineName }).strict();
export const revokeResponse = z.object({ name: machineName, revoked: z.array(agentFingerprint) });

export function sessionChallenge(input: {
  fingerprint: string;
  role: AgentRole;
  timestamp: number;
  nonce: string;
}): string {
  return [
    "access-guild/agent-session/v1",
    input.fingerprint,
    input.role,
    input.timestamp,
    input.nonce,
  ].join("\n");
}

export function rotationChallenge(input: {
  fingerprint: string;
  publicKey: string;
  timestamp: number;
  nonce: string;
}): string {
  return [
    "access-guild/agent-rotate/v1",
    input.fingerprint,
    input.publicKey,
    input.timestamp,
    input.nonce,
  ].join("\n");
}
