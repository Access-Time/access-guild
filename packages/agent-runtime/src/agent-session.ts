import { createPrivateKey, createPublicKey, type KeyObject, randomBytes, sign } from "node:crypto";
import {
  AGENTS_ROUTE,
  type AgentRole,
  agentKeyFingerprint,
  type SessionResponse,
  sessionChallenge,
  sessionResponse,
} from "@access-guild/contracts/agent-pairing";
import { readCredential } from "./credentials.ts";

/**
 * A paired machine's side of the bridge's session exchange: it signs a fresh challenge with its
 * private key and gets a short-lived session token, which it then presents as its bearer to the
 * Board gateway and repository access. The private key is read from its file at each signing and
 * never leaves this process; neither it nor a token is ever logged.
 */

/** A paired machine's Ed25519 key, as its PKCS#8 PEM file holds it. */
export interface AgentKey {
  privateKey: KeyObject;
  /** The raw public key, base64url: what the registry records. */
  publicKey: string;
  fingerprint: string;
}

/** Reads an agent key from PEM text; throws naming `label` (never the key) when it is not one. */
export function agentKeyOf(pem: string, label = "Agent key"): AgentKey {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new Error(`${label} is not a private key in PEM form; pair the machine again.`);
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`${label} is not an Ed25519 key; pair the machine again.`);
  }
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x as string;
  return { privateKey, publicKey, fingerprint: agentKeyFingerprint(publicKey) };
}

/** Reads the agent key file at use time; fails closed naming the credential, never its value. */
export function readAgentKey(file: string, label = "Agent key"): AgentKey {
  return agentKeyOf(readCredential(file, label), label);
}

/**
 * The bridge refused this key for good (unknown, revoked, replaced or rotated key, or a role it is
 * not paired as): no retry helps until the operator pairs the machine again.
 */
export class AgentSessionRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The bridge could not answer now, or refused for a reason that may pass (clock, rate limit). */
export class AgentSessionUnavailable extends Error {}

export interface SessionRequestOptions {
  /** The bridge's origin, or any URL on it. */
  bridgeUrl: string;
  key: AgentKey;
  role: AgentRole;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

/** Asks the bridge for a session token for `key` as `role`. */
export async function requestSession(options: SessionRequestOptions): Promise<SessionResponse> {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const challenge = {
    fingerprint: options.key.fingerprint,
    role: options.role,
    timestamp: Math.floor(now() / 1000),
    nonce: randomBytes(18).toString("base64url"),
  };
  const signature = sign(null, Buffer.from(sessionChallenge(challenge)), options.key.privateKey);
  let response: Response;
  try {
    response = await send(`${new URL(options.bridgeUrl).origin}${AGENTS_ROUTE}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...challenge, signature: signature.toString("base64url") }),
      signal: options.signal ?? AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new AgentSessionUnavailable(`the bridge is unreachable (${(error as Error).name})`);
  }
  const body = (await response.json().catch(() => ({}))) as {
    error?: { code?: unknown; message?: unknown };
  };
  if (!response.ok) {
    const code = typeof body.error?.code === "string" ? body.error.code : `http_${response.status}`;
    const message =
      typeof body.error?.message === "string" ? body.error.message.slice(0, 300) : "no reason";
    const refusal = `the bridge refused a session for key ${options.key.fingerprint} (${response.status} ${code}: ${message})`;
    if (["unknown_key", "key_revoked", "bad_signature", "role_not_paired"].includes(code)) {
      throw new AgentSessionRefused(response.status, code, refusal);
    }
    throw new AgentSessionUnavailable(refusal);
  }
  const parsed = sessionResponse.safeParse(body);
  if (!parsed.success) throw new AgentSessionUnavailable("the bridge sent an unexpected session");
  return parsed.data;
}

export interface AgentSessionOptions extends Omit<SessionRequestOptions, "key"> {
  /** The agent key's PEM file, read at each signing. */
  keyFile: string;
  /** A token is renewed once less than this is left of it; 5 minutes by default. */
  renewBeforeMs?: number;
}

/** A paired machine's session with the bridge: a token, renewed before it expires. */
export interface AgentSession {
  /** A token valid for at least `renewBeforeMs` more, renewed when needed. */
  token(): Promise<string>;
  /** Forgets the current token, so the next `token()` asks for a new one. */
  invalidate(): void;
  /** The machine's name in the registry, once a session was issued. */
  name(): string | undefined;
}

export function agentSession(options: AgentSessionOptions): AgentSession {
  const now = options.now ?? Date.now;
  const renewBefore = options.renewBeforeMs ?? 5 * 60_000;
  let current: { token: string; expiresAt: number; name: string } | undefined;
  let renewing: Promise<string> | undefined;
  return {
    async token() {
      if (current && current.expiresAt - renewBefore > now()) return current.token;
      renewing ??= (async () => {
        try {
          const key = readAgentKey(options.keyFile);
          const issued = await requestSession({ ...options, key });
          current = {
            token: issued.token,
            expiresAt: Date.parse(issued.expiresAt),
            name: issued.name,
          };
          return issued.token;
        } finally {
          renewing = undefined;
        }
      })();
      return renewing;
    },
    invalidate() {
      current = undefined;
    },
    name: () => current?.name,
  };
}
