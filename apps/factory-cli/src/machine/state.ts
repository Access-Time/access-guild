import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentRole } from "@access-guild/contracts/agent-pairing";
import { AGENTS, type Agent } from "./agents.ts";

export interface ComposeSettings {
  [setting: string]: string | undefined;
  FACTORY_STATE_DIR: string;
  MODEL_API_URL?: string;
  FACTORY_UID: string;
  FACTORY_GID: string;
  BOARD_CHANNEL?: string;
  BOARD_TRUSTED_PRODUCER?: string;
  REVIEW_DEADLINE_MINUTES?: string;
  EXPLAIN_DEADLINE_MINUTES?: string;
  BRIDGE_URL?: string;
}

const BOARD_SETTINGS = ["BOARD_CHANNEL", "BOARD_TRUSTED_PRODUCER"] as const;
const OPERATOR_SETTINGS = [
  "BRIDGE_URL",
  "MODEL_API_URL",
  "REVIEW_DEADLINE_MINUTES",
  "EXPLAIN_DEADLINE_MINUTES",
] as const;
export const IMAGE_NODE_ID = "1000";

const POSITIVE_WHOLE_NUMBER = /^[1-9]\d*$/;

export function agentModel(settings: ComposeSettings, agent: Agent): string {
  return settings[agent.modelSetting] ?? agent.defaultModel;
}

export function agentPort(settings: ComposeSettings, agent: Agent): string {
  return settings[agent.portSetting] ?? agent.defaultPort;
}

function checkAgentIds(uid: string, gid: string): void {
  if (!POSITIVE_WHOLE_NUMBER.test(uid) || !POSITIVE_WHOLE_NUMBER.test(gid)) {
    throw new Error(
      `FACTORY_UID/FACTORY_GID must be non-zero numeric ids (got ${uid || '""'}/${gid || '""'}): agents must never run as root. ` +
        "Run `pnpm factory bootstrap` as the non-root user that operates the factory.",
    );
  }
}

export interface HostUser {
  platform: NodeJS.Platform;
  uid: number;
  gid: number;
}

export function currentHost(): HostUser {
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
  };
}

function operatorIds(host: HostUser): { uid: string; gid: string } {
  const dockerDesktopMapsMountOwners = host.platform !== "linux";
  if (dockerDesktopMapsMountOwners) return { uid: IMAGE_NODE_ID, gid: IMAGE_NODE_ID };
  if (host.uid === 0 || host.gid === 0) {
    throw new Error(
      "Run bootstrap as the non-root user (with a non-root primary group) that operates the factory: agents run as that user's uid/gid to read its secrets, and must never run as root.",
    );
  }
  return { uid: String(host.uid), gid: String(host.gid) };
}

export function secretFiles(): string[] {
  return [MODEL_KEY_FILE, AGENT_KEY_FILE, ...AGENTS.map((agent) => agent.eveKeyFile)];
}

export function checkSecretAccess(settings: ComposeSettings, host: HostUser): void {
  if (host.platform !== "linux") return;
  for (const file of secretFiles()) {
    const path = join(settings.FACTORY_STATE_DIR, file);
    if (!existsSync(path)) continue;
    const owner = statSync(path).uid;
    if (String(owner) !== settings.FACTORY_UID) {
      throw new Error(
        `Agent secret ${path} is owned by uid ${owner}, but agent containers run as uid ${settings.FACTORY_UID} and cannot read it (mode 0400). ` +
          "Run `pnpm factory bootstrap` as the user that owns the state directory, then `pnpm factory up`.",
      );
    }
  }
}

export interface BootstrapOptions {
  stateDir: string;
  envFile: string;
  models?: Partial<Record<AgentRole, string>>;
  ports?: Partial<Record<AgentRole, string>>;
  host?: HostUser;
}

export interface BootstrapResult {
  created: boolean;
  stateDir: string;
  envFile: string;
  settings: ComposeSettings;
}

export const MODEL_KEY_FILE = "model-key";

export const AGENT_KEY_FILE = "agent-key";

const LEGACY_MACHINE_KEY_FILES = {
  [MODEL_KEY_FILE]: "reviewer/model-key",
  [AGENT_KEY_FILE]: "reviewer/agent-key",
};

const REPOSITORY_ACCESS_PATH = "/api/github/repository-access";
const BRIDGE_PRODUCER_PROFILE = "bridge";

const SECRET_MODE = 0o400;
const PRIVATE_DIR_MODE = 0o700;

export function ensurePrivateDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { mode: PRIVATE_DIR_MODE });
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(
      `Refusing to use ${path}: permissions ${mode.toString(8)} allow other users; expected 700.`,
    );
  }
}

function writeSecret(path: string, contents: string): void {
  writeFileSync(path, contents, { mode: SECRET_MODE, flag: "wx" });
  chmodSync(path, SECRET_MODE);
}

function replaceSecret(path: string, contents: string): void {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeSecret(temporary, contents);
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function newKey(): string {
  return randomBytes(32).toString("base64url");
}

export function readComposeSettings(envFile: string): Partial<ComposeSettings> {
  if (!existsSync(envFile)) return {};
  const settings: Record<string, string> = {};
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] && match[2] !== undefined) settings[match[1]] = match[2];
  }
  return settings;
}

export function loadComposeSettings(
  envFile: string,
  env: NodeJS.ProcessEnv = process.env,
): ComposeSettings {
  const values = readComposeSettings(envFile);
  if (!values.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  if (values.REVIEWER_UID !== undefined && values.FACTORY_UID === undefined) {
    throw new Error(
      "The factory settings predate machine-level agent settings; run `pnpm factory bootstrap` to update them.",
    );
  }
  const settings = {
    FACTORY_UID: IMAGE_NODE_ID,
    FACTORY_GID: IMAGE_NODE_ID,
    ...values,
  } as ComposeSettings;
  rejectShellOverrides(settings, envFile, env);
  checkAgentIds(settings.FACTORY_UID, settings.FACTORY_GID);
  return settings;
}

function rejectShellOverrides(
  settings: ComposeSettings,
  envFile: string,
  env: NodeJS.ProcessEnv,
): void {
  const overrides = Object.entries(settings)
    .filter(([key, value]) => env[key] !== undefined && env[key] !== value)
    .map(([key, value]) => `${key}=${env[key]} (.env: ${value})`);
  if (overrides.length > 0) {
    throw new Error(
      `Exported shell variables override ${envFile}: ${overrides.join(", ")}. ` +
        "Compose would use them instead of the bootstrapped settings; unset them, or change settings with `pnpm factory bootstrap`.",
    );
  }
}

function writeComposeSettings(envFile: string, settings: ComposeSettings): void {
  const lines = [
    "# Generated by `pnpm factory bootstrap`. Non-secret Compose settings only.",
    ...Object.entries(settings)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${value}`),
  ];
  writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600 });
}

export function bootstrapState(options: BootstrapOptions): BootstrapResult {
  const { stateDir, envFile } = options;
  const ids = operatorIds(options.host ?? currentHost());
  ensurePrivateDir(stateDir);
  moveLegacyMachineKeys(stateDir);

  let created = false;
  for (const agent of AGENTS) {
    ensurePrivateDir(join(stateDir, agent.role));
    ensurePrivateDir(join(stateDir, agent.controlDir));
    const eveKey = join(stateDir, agent.eveKeyFile);
    if (!existsSync(eveKey)) {
      writeSecret(eveKey, `${newKey()}\n`);
      created = true;
    }
  }
  for (const file of [MODEL_KEY_FILE, AGENT_KEY_FILE]) {
    const path = join(stateDir, file);
    if (!existsSync(path)) writeSecret(path, "");
  }

  const previous = readComposeSettings(envFile);
  const settings: ComposeSettings = {
    FACTORY_STATE_DIR: stateDir,
    FACTORY_UID: ids.uid,
    FACTORY_GID: ids.gid,
  };
  for (const agent of AGENTS) {
    settings[agent.modelSetting] =
      options.models?.[agent.role] ?? previous[agent.modelSetting] ?? agent.defaultModel;
    settings[agent.portSetting] =
      options.ports?.[agent.role] ?? previous[agent.portSetting] ?? agent.defaultPort;
  }
  for (const key of [...BOARD_SETTINGS, ...OPERATOR_SETTINGS] as const) {
    const value = previous[key];
    if (value) settings[key] = value;
  }
  writeComposeSettings(envFile, settings);
  return { created, stateDir, envFile, settings };
}

function moveLegacyMachineKeys(stateDir: string): void {
  for (const [file, legacy] of Object.entries(LEGACY_MACHINE_KEY_FILES)) {
    const path = join(stateDir, file);
    const legacyPath = join(stateDir, legacy);
    if (existsSync(legacyPath) && !hasContent(path)) {
      if (existsSync(path)) unlinkSync(path);
      renameSync(legacyPath, path);
    }
  }
}

const BRIDGE_PRINCIPAL = /^([a-z]+:[^\s+]+)(\+bridge)?$/;

export interface BoardSetup {
  envFile: string;
  channel: string;
  producer: string;
}

export function configureBoard(setup: BoardSetup): { trustedProducer: string } {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  const principal = BRIDGE_PRINCIPAL.exec(setup.producer)?.[1];
  if (!principal) {
    throw new Error(
      `The producer must be the bridge's principal, such as vercel:project:<id>:production (or its actor <principal>+${BRIDGE_PRODUCER_PROFILE}), not a handle or another profile (got "${setup.producer}").`,
    );
  }
  if (!/^[A-Za-z0-9_./-]+$/.test(setup.channel)) {
    throw new Error(`Invalid Board channel "${setup.channel}".`);
  }
  const trustedProducer = `${principal}+${BRIDGE_PRODUCER_PROFILE}`;
  const settings = { ...previous } as ComposeSettings & Record<string, string>;
  settings.BOARD_CHANNEL = setup.channel;
  settings.BOARD_TRUSTED_PRODUCER = trustedProducer;
  writeComposeSettings(setup.envFile, settings);
  return { trustedProducer };
}

export function checkAgentsStartable(settings: ComposeSettings): void {
  const modelProblems: string[] = [];
  if (!settings.MODEL_API_URL) modelProblems.push("MODEL_API_URL is not set");
  const modelKeyPath = join(settings.FACTORY_STATE_DIR, MODEL_KEY_FILE);
  if (!existsSync(modelKeyPath) || readFileSync(modelKeyPath, "utf8").trim() === "") {
    modelProblems.push(`the model API key (${modelKeyPath}) is missing or empty`);
  }
  if (modelProblems.length > 0) {
    throw new Error(
      `Cannot start the agents: ${modelProblems.join(" and ")}. Run \`pnpm factory model-api --url <model API URL> --key-file <client key file>\` (docs/setup.md), then \`pnpm factory up\`.`,
    );
  }
  const problems: string[] = [];
  if (!settings.BRIDGE_URL) problems.push("BRIDGE_URL is not set");
  if (!isPaired(settings)) {
    problems.push(
      `this machine is not paired with the bridge (${join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE)} is missing or empty)`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Cannot start the agents: ${problems.join(" and ")}. Run \`pnpm factory setup\` to pair it with a pairing code (docs/setup.md), then \`pnpm factory up\`.`,
    );
  }
}

export function isPaired(settings: Pick<ComposeSettings, "FACTORY_STATE_DIR">): boolean {
  return hasContent(join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE));
}

function hasContent(path: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8").trim() !== "";
}

export const STAGED_AGENT_KEY_FILE = `${AGENT_KEY_FILE}.next`;

function pemFile(pem: string): string {
  return pem.endsWith("\n") ? pem : `${pem}\n`;
}

export function storeAgentKey(stateDir: string, pem: string): string {
  ensurePrivateDir(stateDir);
  const path = join(stateDir, AGENT_KEY_FILE);
  replaceSecret(path, pemFile(pem));
  return path;
}

export function stageAgentKey(stateDir: string, pem: string): string {
  ensurePrivateDir(stateDir);
  const path = join(stateDir, STAGED_AGENT_KEY_FILE);
  replaceSecret(path, pemFile(pem));
  return path;
}

export function commitStagedAgentKey(stateDir: string): string {
  const path = join(stateDir, AGENT_KEY_FILE);
  renameSync(join(stateDir, STAGED_AGENT_KEY_FILE), path);
  return path;
}

export function discardStagedAgentKey(stateDir: string): void {
  rmSync(join(stateDir, STAGED_AGENT_KEY_FILE), { force: true });
}

export interface BridgeAccessSetup {
  envFile: string;
  url: string;
}

export function bridgeOrigin(envFile: string, url: string | undefined): string {
  const configured = url ?? readComposeSettings(envFile).BRIDGE_URL;
  if (!configured) {
    throw new Error(
      "No bridge URL: pass --url https://<bridge production domain>, or run `pnpm factory setup`.",
    );
  }
  return bridgeUrl(configured).origin;
}

function bridgeUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid bridge URL "${value}".`);
  }
  if (url.protocol !== "https:" || url.search || url.hash || url.username) {
    throw new Error(
      "The bridge URL must be a plain https:// URL of the bridge's production domain.",
    );
  }
  return url;
}

export function configureBridgeAccess(setup: BridgeAccessSetup): { url: string } {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  const url = bridgeUrl(setup.url);
  if (url.pathname === "/" || url.pathname === "") url.pathname = REPOSITORY_ACCESS_PATH;
  if (url.pathname !== REPOSITORY_ACCESS_PATH) {
    throw new Error(
      `The bridge URL must be the production domain or its ${REPOSITORY_ACCESS_PATH} route.`,
    );
  }
  const settings = { ...previous } as ComposeSettings;
  settings.BRIDGE_URL = url.toString();
  writeComposeSettings(setup.envFile, settings);
  return { url: url.toString() };
}

export const SAME_MACHINE_HOST = "host.docker.internal";

export interface ModelApiSetup {
  envFile: string;
  url: string;
  keyFile: string;
}

export function modelApiUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid model API URL "${value}".`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
    throw new Error("The model API URL must be a plain http:// or https:// base URL.");
  }
  if (url.username || url.password) {
    throw new Error(
      "The model API URL must not carry credentials; pass the client key with --key-file.",
    );
  }
  if (url.protocol === "http:" && url.hostname.toLowerCase() !== SAME_MACHINE_HOST) {
    throw new Error(
      `Plain http:// is accepted only for a model API on the same machine (${SAME_MACHINE_HOST}), not ${url.hostname}; use https:// so the key is never sent in clear text.`,
    );
  }
  return url;
}

export function configureModelApi(setup: ModelApiSetup): { url: string } {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  const url = modelApiUrl(setup.url);
  let key: string;
  try {
    key = readFileSync(setup.keyFile, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`Cannot read the key file ${setup.keyFile} (${code}).`);
  }
  if (key === "" || /\s/.test(key)) {
    throw new Error(`The key file ${setup.keyFile} must hold exactly one key on one line.`);
  }
  ensurePrivateDir(previous.FACTORY_STATE_DIR);
  replaceSecret(join(previous.FACTORY_STATE_DIR, MODEL_KEY_FILE), `${key}\n`);
  const base = url.toString().replace(/\/+$/, "");
  const settings = { ...previous } as ComposeSettings;
  settings.MODEL_API_URL = base;
  writeComposeSettings(setup.envFile, settings);
  return { url: base };
}
