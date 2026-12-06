import { createPrivateKey, createPublicKey, type KeyObject, randomBytes, sign } from "node:crypto";
import {
  AGENTS_ROUTE,
  agentKeyFingerprint,
  type SessionResponse,
  sessionChallenge,
  sessionResponse,
} from "@access-guild/contracts/agent-pairing";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { readCredential } from "./credentials.ts";

export interface AgentKey {
  privateKey: KeyObject;
  publicKey: string;
  fingerprint: string;
}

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

export function readAgentKey(file: string, label = "Agent key"): AgentKey {
  return agentKeyOf(readCredential(file, label), label);
}

export class AgentSessionRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class AgentSessionUnavailable extends Error {}

export interface SessionRequestOptions {
  bridgeUrl: string;
  key: AgentKey;
  role: AgentRole;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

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
  keyFile: string;
  renewBeforeMs?: number;
}

export interface AgentSession {
  token(): Promise<string>;
  invalidate(): void;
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
