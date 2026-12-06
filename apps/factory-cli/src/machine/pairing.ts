import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  AgentSessionRefused,
  agentKeyOf,
  agentSession,
  requestSession,
} from "@access-guild/agent-runtime/agent-session";
import {
  AGENTS_ROUTE,
  type AgentView,
  agentKeyFingerprint,
  agentsResponse,
  pairingCodeResponse,
  pairResponse,
  revokeResponse,
  rotationChallenge,
} from "@access-guild/contracts/agent-pairing";
import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-roles";
import {
  AGENT_KEY_FILE,
  type ComposeSettings,
  commitStagedAgentKey,
  discardStagedAgentKey,
  isPaired,
  STAGED_AGENT_KEY_FILE,
  stageAgentKey,
} from "./state.ts";

export const DEFAULT_ADMIN_SECRET_FILE = join(homedir(), ".access-guild", "admin-secret");
const MIN_ADMIN_SECRET_LENGTH = 32;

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

export function pairingAdvice(error: PairingFailed, name: string): string {
  const newCode = `Make a new code on a trusted machine: \`pnpm factory pair create --name ${name} --agents ${AGENT_ROLES.join(",")}\`.`;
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

export function newAgentKey(): { pem: string; publicKey: string; fingerprint: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "jwk" }).x as string;
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    publicKey: raw,
    fingerprint: agentKeyFingerprint(raw),
  };
}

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
  bridgeUrl: string;
  fetch?: typeof fetch;
}

interface ContractSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function call<T>(
  options: BridgeCall,
  method: "GET" | "POST",
  path: string,
  schema: ContractSchema<T>,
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

export function pairMachine(
  options: BridgeCall & { code: string; name: string; publicKey: string },
): Promise<AgentView> {
  return call(options, "POST", "/pair", pairResponse, {
    code: options.code,
    name: options.name,
    publicKey: options.publicKey,
  });
}

export interface NewAgentKey {
  pem: string;
  publicKey: string;
}

export async function rotateMachineKey(
  options: BridgeCall & { pem: string; next: NewAgentKey; now?: () => number },
): Promise<{ agent: AgentView; previous: string }> {
  const current = agentKeyOf(options.pem, "This machine's agent key");
  const input = {
    fingerprint: current.fingerprint,
    publicKey: options.next.publicKey,
    timestamp: Math.floor((options.now ?? Date.now)() / 1000),
    nonce: randomBytes(18).toString("base64url"),
  };
  const text = Buffer.from(rotationChallenge(input));
  const agent = await call(options, "POST", "/rotate", pairResponse, {
    ...input,
    signature: sign(null, text, current.privateKey).toString("base64url"),
    proof: sign(null, text, agentKeyOf(options.next.pem).privateKey).toString("base64url"),
  });
  return { agent, previous: current.fingerprint };
}

export async function rotateThisMachineKey(
  options: BridgeCall & { stateDir: string; now?: () => number },
): Promise<{ agent: AgentView; previous: string; keyFile: string }> {
  if (!isPaired({ FACTORY_STATE_DIR: options.stateDir })) {
    throw new Error("This machine is not paired; run `pnpm factory setup` to pair it.");
  }
  const pem = readFileSync(join(options.stateDir, AGENT_KEY_FILE), "utf8");
  const next = newAgentKey();
  stageAgentKey(options.stateDir, next.pem);
  let rotated: { agent: AgentView; previous: string };
  try {
    rotated = await rotateMachineKey({ ...options, pem, next });
  } catch (error) {
    if (bridgeAnswerLost(error)) {
      throw new PairingFailed(
        0,
        "rotation_unconfirmed",
        `${error instanceof Error ? error.message : String(error)} The bridge may have ended the old key. The new key is kept as ${STAGED_AGENT_KEY_FILE}; run \`pnpm factory pair rotate\` again when the bridge answers, and it keeps whichever key the bridge accepts.`,
      );
    }
    discardStagedAgentKey(options.stateDir);
    throw error;
  }
  return { ...rotated, keyFile: commitStagedAgentKey(options.stateDir) };
}

export type SettledRotation =
  | { kind: "none" }
  | { kind: "adopted"; fingerprint: string }
  | { kind: "discarded"; reason: string };

export async function settleInterruptedRotation(
  options: BridgeCall & { stateDir: string },
): Promise<SettledRotation> {
  const staged = join(options.stateDir, STAGED_AGENT_KEY_FILE);
  if (!existsSync(staged)) return { kind: "none" };
  let key: ReturnType<typeof agentKeyOf>;
  try {
    key = agentKeyOf(readFileSync(staged, "utf8"), "The staged agent key");
  } catch {
    discardStagedAgentKey(options.stateDir);
    return {
      kind: "discarded",
      reason: `${STAGED_AGENT_KEY_FILE} from an interrupted rotation is empty or damaged`,
    };
  }
  const adopt = (): SettledRotation => {
    commitStagedAgentKey(options.stateDir);
    return { kind: "adopted", fingerprint: key.fingerprint };
  };
  for (const role of AGENT_ROLES) {
    try {
      await requestSession({
        bridgeUrl: options.bridgeUrl,
        key,
        role,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      return adopt();
    } catch (error) {
      if (error instanceof AgentSessionRefused && error.code === "role_not_paired") continue;
      if (error instanceof AgentSessionRefused) {
        discardStagedAgentKey(options.stateDir);
        return {
          kind: "discarded",
          reason: `the bridge never accepted the key ${key.fingerprint} from an interrupted rotation`,
        };
      }
      throw new PairingFailed(
        0,
        "unreachable",
        `Cannot ask the bridge which key it accepts (${error instanceof Error ? error.message : String(error)}). The staged key is kept; try again when the bridge answers.`,
      );
    }
  }
  return adopt();
}

function bridgeAnswerLost(error: unknown): boolean {
  return error instanceof PairingFailed && !(error.status >= 400 && error.status < 500);
}

export interface RegistryBearerOptions extends BridgeCall {
  adminSecretFile: string | undefined;
  defaultAdminSecretFile: string;
  machine: () => Pick<ComposeSettings, "FACTORY_STATE_DIR">;
}

export async function registryBearer(options: RegistryBearerOptions): Promise<string> {
  const adminFile = options.adminSecretFile ?? options.defaultAdminSecretFile;
  if (options.adminSecretFile !== undefined || existsSync(adminFile)) {
    return readAdminSecret(adminFile);
  }
  const machine = options.machine();
  if (!isPaired(machine)) {
    throw new Error(
      `No admin secret at ${adminFile} and this machine is not paired: pass --admin-secret-file, or run \`pnpm factory setup\`.`,
    );
  }
  let refusal: AgentSessionRefused | undefined;
  for (const role of AGENT_ROLES) {
    try {
      return await agentSession({
        bridgeUrl: options.bridgeUrl,
        keyFile: join(machine.FACTORY_STATE_DIR, AGENT_KEY_FILE),
        role,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }).token();
    } catch (error) {
      if (!(error instanceof AgentSessionRefused && error.code === "role_not_paired")) throw error;
      refusal = error;
    }
  }
  throw refusal;
}

export async function listAgents(options: BridgeCall & { bearer: string }): Promise<AgentView[]> {
  return (await call(options, "GET", "", agentsResponse, undefined, `Bearer ${options.bearer}`))
    .agents;
}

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
