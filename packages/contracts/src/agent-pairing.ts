import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * The agent pairing exchange between an agent machine and the GitHub bridge: pairing codes,
 * pairing a machine's public key, session tokens and key rotation. The bridge's agent registry
 * holds each paired machine's record; these are only the requests and answers that cross HTTP,
 * and the exact texts a machine signs.
 */

/** Where the bridge serves the exchange: `<bridge origin>/api/agents/…`. */
export const AGENTS_ROUTE = "/api/agents";

/**
 * The roles a paired machine can hold. The role fixes what the bridge lets a session token do:
 * `reviewer` works review tasks through the Board gateway as `<bridge principal>+reviewer` and
 * gets repository access for the tasks it holds. A new role is added at the end, never between:
 * a pairing code carries the roles as positions in this list.
 */
export const AGENT_ROLES = ["reviewer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** A pairing code stays valid this long, at most; it works once. */
export const PAIRING_CODE_TTL_S = 600;
/** A session token stays valid this long; the bridge reads the registry only when it issues one. */
export const SESSION_TTL_S = 900;
/** A signed session or rotation request is accepted this far from the bridge's clock. */
export const SIGNATURE_WINDOW_S = 120;

/** A machine's name: lowercase letters, digits and inner hyphens, 1 to 40 characters. */
export const agentName = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
    "a machine name is 1 to 40 lowercase letters, digits and inner hyphens",
  );
export const agentRole = z.enum(AGENT_ROLES);
/** The roles of one machine: at least one, each at most once. */
export const agentRoles = z
  .array(agentRole)
  .min(1)
  .max(AGENT_ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, "each role at most once");
/** An Ed25519 public key: its 32 raw bytes, base64url without padding. */
export const agentPublicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** A key's fingerprint: the first 16 hex digits of the SHA-256 of its raw bytes. */
export const agentFingerprint = z.string().regex(/^[0-9a-f]{16}$/);
/** An Ed25519 signature: its 64 raw bytes, base64url without padding. */
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
/** A fresh random value of the signer's, so no two signed texts are the same. */
const nonce = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
/** Seconds since the epoch, by the signer's clock. */
const timestamp = z.number().int().positive();

export function agentKeyFingerprint(publicKey: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex")
    .slice(0, 16);
}

/** `POST /api/agents/pairing-codes`, with the admin secret: a code for one machine's name and roles. */
export const pairingCodeRequest = z.object({ name: agentName, roles: agentRoles }).strict();
export const pairingCodeResponse = z.object({
  code: z.string(),
  name: agentName,
  roles: agentRoles,
  expiresAt: z.string(),
});

/** `POST /api/agents/pair`: the code, the name it was made for and the machine's new public key. */
export const pairRequest = z
  .object({ code: z.string().min(1).max(32), name: agentName, publicKey: agentPublicKey })
  .strict();

/** A machine as the registry knows it. Revoked, replaced and rotated keys get no session token. */
export const agentView = z.object({
  name: agentName,
  roles: agentRoles,
  fingerprint: agentFingerprint,
  pairedAt: z.string(),
  status: z.enum(["active", "revoked", "replaced", "rotated"]),
  /** When the key last got a session token, as far as the bridge recorded it. */
  lastSeen: z.string().optional(),
});
export type AgentView = z.infer<typeof agentView>;
export const pairResponse = agentView;

/** `POST /api/agents/session`: a signature over `sessionChallenge`, for a session token of one role. */
export const sessionRequest = z
  .object({ fingerprint: agentFingerprint, role: agentRole, timestamp, nonce, signature })
  .strict();
export const sessionResponse = z.object({
  token: z.string(),
  expiresAt: z.string(),
  name: agentName,
  role: agentRole,
  fingerprint: agentFingerprint,
});
export type SessionResponse = z.infer<typeof sessionResponse>;

/**
 * `POST /api/agents/rotate`: the machine's current key signs its new public key (`signature`),
 * and the new key signs the same text (`proof`), so the bridge knows the machine holds both.
 */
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

/** `GET /api/agents`, with the admin secret or a session token: every machine the registry holds. */
export const agentsResponse = z.object({ agents: z.array(agentView) });

/** `POST /api/agents/revoke`, with the admin secret: every active key of the named machine. */
export const revokeRequest = z.object({ name: agentName }).strict();
export const revokeResponse = z.object({ name: agentName, revoked: z.array(agentFingerprint) });

/** The exact text a machine signs to ask for a session token. */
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

/** The exact text both keys sign to rotate a machine's key. */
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
