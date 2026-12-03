import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { agentKeyOf } from "@access-guild/agent-runtime/agent-session";
import {
  AGENTS_ROUTE,
  type AgentRole,
  type AgentView,
  agentKeyFingerprint,
  agentsResponse,
  pairingCodeResponse,
  pairResponse,
  revokeResponse,
  rotationChallenge,
} from "@access-guild/contracts/agent-pairing";

/**
 * The operator's side of agent pairing with the GitHub bridge (`/api/agents`): pairing codes and
 * revocation with the admin secret, pairing and key rotation with this machine's own keys, and
 * the registry listing. The admin secret and private keys are sent nowhere but where named here
 * and never printed; the only secret shown is a pairing code, to the operator who made it.
 */

/** Where the operator keeps a copy of the bridge's `AGENT_ADMIN_SECRET` on a trusted machine. */
export const DEFAULT_ADMIN_SECRET_FILE = join(homedir(), ".access-guild", "admin-secret");
const MIN_ADMIN_SECRET_LENGTH = 32;

/**
 * Reads the operator's copy of the admin secret. Refuses a file other users can read, and a
 * secret shorter than the bridge accepts; the message names the file, never the value.
 */
export function readAdminSecret(file: string): string {
  const path = resolve(file);
  let secret: string;
  try {
    if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
      throw new Error(
        `The admin secret file ${path} is readable by other users; run \`chmod 600 ${path}\`.`,
      );
    }
    secret = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No admin secret file at ${path}. Keep your copy of the bridge's AGENT_ADMIN_SECRET there (docs/setup.md), or pass --admin-secret-file.`,
      );
    }
    throw error;
  }
  if (secret.length < MIN_ADMIN_SECRET_LENGTH) {
    throw new Error(
      `The admin secret in ${path} is shorter than ${MIN_ADMIN_SECRET_LENGTH} characters; the bridge refuses it.`,
    );
  }
  return secret;
}

/** A machine name the registry accepts, made from a host name: `Bogdans-MacBook.local` → `bogdans-macbook`. */
export function suggestedAgentName(hostname: string): string {
  const name = hostname
    .split(".")[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return name || "factory";
}

/** What the operator does next when the bridge refuses a pairing step. */
export function pairingAdvice(error: PairingFailed, name: string): string {
  const newCode = `Make a new code on a trusted machine: \`pnpm factory pair create --name ${name} --agents reviewer\`.`;
  switch (error.code) {
    case "invalid_code":
      return `${error.message} The code is wrong, older than 10 minutes, or made for another name. ${newCode}`;
    case "already_used":
      return `${error.message} Each code pairs one machine once. ${newCode}`;
    case "key_known":
      return `${error.message} This key is in the registry already; run setup again to make a new key.`;
    case "misconfigured":
      return `${error.message} Store AGENT_ADMIN_SECRET on the bridge's Vercel project and redeploy it (docs/setup.md).`;
    case "unauthorized":
      return `${error.message} The admin secret does not match the bridge's AGENT_ADMIN_SECRET.`;
    default:
      return error.message;
  }
}

/** A new Ed25519 agent key: the PEM to store (never printed) and what the bridge records. */
export function newAgentKey(): { pem: string; publicKey: string; fingerprint: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "jwk" }).x as string;
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    publicKey: raw,
    fingerprint: agentKeyFingerprint(raw),
  };
}

/** The bridge refused, or could not answer: its reason, never a credential. */
export class PairingFailed extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface BridgeCall {
  /** The bridge's origin, or any URL on it. */
  bridgeUrl: string;
  fetch?: typeof fetch;
}

/** A contract schema, as far as `call` uses it. */
interface Answer<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function call<T>(
  options: BridgeCall,
  method: "GET" | "POST",
  path: string,
  schema: Answer<T>,
  body?: unknown,
  authorization?: string,
): Promise<T> {
  const url = `${new URL(options.bridgeUrl).origin}${AGENTS_ROUTE}${path}`;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(authorization ? { authorization } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new PairingFailed(0, "unreachable", `Nothing answers at ${url}; check the bridge URL.`);
  }
  const answer = (await response.json().catch(() => ({}))) as {
    error?: { code?: unknown; message?: unknown };
  };
  if (!response.ok) {
    const code = typeof answer.error?.code === "string" ? answer.error.code : "error";
    const message =
      typeof answer.error?.message === "string"
        ? answer.error.message.slice(0, 300)
        : `answer ${response.status}`;
    if (response.status === 404 && code === "error") {
      throw new PairingFailed(
        404,
        "no_route",
        `${url} answers 404: the deployed bridge has no agent pairing yet; redeploy it.`,
      );
    }
    throw new PairingFailed(response.status, code, `The bridge refused: ${message} (${code}).`);
  }
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    throw new PairingFailed(response.status, "unexpected", `The bridge sent an unexpected answer.`);
  }
  return parsed.data;
}

/** A one-use pairing code for `name` and `roles`, made with the admin secret. */
export function createPairingCode(
  options: BridgeCall & { adminSecret: string; name: string; roles: AgentRole[] },
) {
  return call(
    options,
    "POST",
    "/pairing-codes",
    pairingCodeResponse,
    { name: options.name, roles: options.roles },
    `Bearer ${options.adminSecret}`,
  );
}

/** Pairs this machine's new public key under `name` with a pairing code. */
export function pairMachine(
  options: BridgeCall & { code: string; name: string; publicKey: string },
): Promise<AgentView> {
  return call(options, "POST", "/pair", pairResponse, {
    code: options.code,
    name: options.name,
    publicKey: options.publicKey,
  });
}

/**
 * Replaces this machine's key: the current key signs the new public key, and the new key signs
 * the same text. Answers the new key's PEM (to store) and the registry's record of it.
 */
export async function rotateMachineKey(
  options: BridgeCall & { pem: string; now?: () => number },
): Promise<{ pem: string; agent: AgentView; previous: string }> {
  const current = agentKeyOf(options.pem, "This machine's agent key");
  const next = newAgentKey();
  const input = {
    fingerprint: current.fingerprint,
    publicKey: next.publicKey,
    timestamp: Math.floor((options.now ?? Date.now)() / 1000),
    nonce: randomBytes(18).toString("base64url"),
  };
  const text = Buffer.from(rotationChallenge(input));
  const agent = await call(options, "POST", "/rotate", pairResponse, {
    ...input,
    signature: sign(null, text, current.privateKey).toString("base64url"),
    proof: sign(null, text, agentKeyOf(next.pem).privateKey).toString("base64url"),
  });
  return { pem: next.pem, agent, previous: current.fingerprint };
}

/** Every machine the registry holds, for the admin secret or a session token. */
export async function listAgents(options: BridgeCall & { bearer: string }): Promise<AgentView[]> {
  return (await call(options, "GET", "", agentsResponse, undefined, `Bearer ${options.bearer}`))
    .agents;
}

/** Ends every active key of `name`, with the admin secret. */
export function revokeAgent(options: BridgeCall & { adminSecret: string; name: string }) {
  return call(
    options,
    "POST",
    "/revoke",
    revokeResponse,
    { name: options.name },
    `Bearer ${options.adminSecret}`,
  );
}

/** The registry as an aligned table for the terminal. */
export function agentsTable(agents: AgentView[]): string {
  const rows = [
    ["NAME", "ROLES", "KEY", "STATUS", "PAIRED", "LAST SEEN"],
    ...agents.map((agent) => [
      agent.name,
      agent.roles.join(","),
      agent.fingerprint,
      agent.status,
      agent.pairedAt.slice(0, 16).replace("T", " "),
      agent.lastSeen ? agent.lastSeen.slice(0, 16).replace("T", " ") : "-",
    ]),
  ];
  const widths =
    rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
