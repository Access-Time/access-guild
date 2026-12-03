import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Settings Compose reads from the generated `.env`. None of them are secrets. */
export interface ComposeSettings {
  FACTORY_STATE_DIR: string;
  /**
   * The OpenAI-compatible model endpoint the reviewer calls, set by `pnpm factory model-endpoint`.
   * It runs outside this project.
   */
  MODEL_ENDPOINT_URL?: string;
  REVIEWER_MODEL: string;
  REVIEWER_PORT: string;
  /** Host uid/gid the reviewer's `node` user is built with, so it can read its 0400 secrets. */
  REVIEWER_UID: string;
  REVIEWER_GID: string;
  /** Board review work, set by `pnpm factory board-setup`; absent leaves the Board worker off. */
  BOARD_REVIEW_CHANNEL?: string;
  /** The bridge producer actor, `<bridge principal>+github-bridge`. */
  BOARD_TRUSTED_PRODUCER?: string;
  /** Review deadline in minutes: a review task's execution budget; the reviewer defaults to 20. */
  REVIEW_DEADLINE_MINUTES?: string;
  /**
   * The bridge's repository-access URL, set by `pnpm factory bridge-access`. The reviewer derives
   * the Board gateway (`<origin>/api/board-gateway`) from the same origin.
   */
  GITHUB_BRIDGE_URL?: string;
  /**
   * `on` lets fixtures `pnpm factory board-verify` stages serve the bridge's review tasks for
   * that run; anything else, or absent, keeps them off. The operator sets it by hand for the run.
   */
  REVIEW_ACCEPTANCE_FIXTURES?: string;
}

const BOARD_SETTINGS = ["BOARD_REVIEW_CHANNEL", "BOARD_TRUSTED_PRODUCER"] as const;
/**
 * Settings older setups wrote and nothing reads now: the Board team and name (the Board gateway
 * fixes them), a login volume and a Docker network for the model endpoint (the endpoint is now
 * only a URL and a client key), and the retention of local diagnostic evidence (removed).
 */
const RETIRED_SETTINGS = [
  "BOARD_TEAM",
  "BOARD_NAME",
  "PROXY_AUTH_VOLUME",
  "MODEL_NETWORK",
  "DIAGNOSTIC_RETENTION_DAYS",
] as const;

/** The `node` user's ids in the reviewer base image. */
export const IMAGE_NODE_ID = "1000";

const POSITIVE_WHOLE_NUMBER = /^[1-9]\d*$/;

/** The reviewer is built and run with these ids; 0 (root) or anything non-numeric is refused. */
function checkReviewerIds(uid: string, gid: string): void {
  if (!POSITIVE_WHOLE_NUMBER.test(uid) || !POSITIVE_WHOLE_NUMBER.test(gid)) {
    throw new Error(
      `REVIEWER_UID/REVIEWER_GID must be non-zero numeric ids (got ${uid || '""'}/${gid || '""'}): the reviewer must never run as root. ` +
        "Run `pnpm factory bootstrap` as the non-root user that operates the factory.",
    );
  }
}

/** The operator's host account, which owns the bootstrapped secret files. */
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

/**
 * Container user ids for the reviewer. On Linux, bind-mounted secrets keep host ownership,
 * so the reviewer runs as the operator's uid/gid to read its 0400 files without widening
 * their mode. Docker Desktop (macOS, Windows) maps ownership itself, so the image default stays.
 */
function reviewerIds(host: HostUser): { uid: string; gid: string } {
  if (host.platform !== "linux") return { uid: IMAGE_NODE_ID, gid: IMAGE_NODE_ID };
  if (host.uid === 0 || host.gid === 0) {
    throw new Error(
      "Run bootstrap as the non-root user (with a non-root primary group) that operates the factory: the reviewer runs as that user's uid/gid to read its secrets, and must never run as root.",
    );
  }
  return { uid: String(host.uid), gid: String(host.gid) };
}

/**
 * Preflight for Linux hosts: the reviewer container must be able to read its 0400 secret
 * files as the uid it runs with. Fails with the fix instead of a later unreadable-key error.
 */
export function checkReviewerSecretAccess(settings: ComposeSettings, host: HostUser): void {
  if (host.platform !== "linux") return;
  for (const file of [
    MODEL_KEY_FILE,
    SECRET_FILES.reviewerEveKey,
    AGENT_KEY_FILE,
    BRIDGE_KEY_FILE,
  ]) {
    const path = join(settings.FACTORY_STATE_DIR, file);
    if (!existsSync(path)) continue;
    const owner = statSync(path).uid;
    if (String(owner) !== settings.REVIEWER_UID) {
      throw new Error(
        `Reviewer secret ${path} is owned by uid ${owner}, but the reviewer container runs as uid ${settings.REVIEWER_UID} and cannot read it (mode 0400). ` +
          "Run `pnpm factory bootstrap` as the user that owns the state directory, then `pnpm factory up`.",
      );
    }
  }
}

/**
 * Why the running reviewer's numeric ids are unacceptable, or undefined when they are fine:
 * never root, and exactly the ids bootstrap configured (which own its mounted secrets).
 */
export function runningReviewerUserProblem(
  settings: ComposeSettings,
  running: { uid: number; gid: number },
): string | undefined {
  if (running.uid === 0 || running.gid === 0) {
    return `reviewer runs as root (uid ${running.uid}, gid ${running.gid})`;
  }
  if (
    String(running.uid) !== settings.REVIEWER_UID ||
    String(running.gid) !== settings.REVIEWER_GID
  ) {
    return `reviewer runs as uid ${running.uid}/gid ${running.gid}, configured ${settings.REVIEWER_UID}/${settings.REVIEWER_GID}; run \`pnpm factory up\` to rebuild`;
  }
  return undefined;
}

export interface BootstrapOptions {
  stateDir: string;
  envFile: string;
  reviewerModel?: string;
  reviewerPort?: string;
  /** Defaults to the current process's host account. */
  host?: HostUser;
}

export interface BootstrapResult {
  created: boolean;
  stateDir: string;
  envFile: string;
  settings: ComposeSettings;
}

/** Credential files relative to the state directory; Compose mounts these paths. */
export const SECRET_FILES = {
  reviewerEveKey: "reviewer/eve-key",
} as const;

/**
 * The client key the model endpoint issued for the reviewer. Bootstrap creates it empty;
 * `pnpm factory model-endpoint` copies it from the file the endpoint's operator gave.
 */
export const MODEL_KEY_FILE = "reviewer/model-key";

/**
 * Where older setups stored the reviewer's Vercel token for Board. The reviewer now holds no
 * Board credential: `board-setup` deletes this file, and `up` refuses to start while it exists.
 */
export const RETIRED_BOARD_TOKEN_FILE = "reviewer/board-token";

/**
 * This machine's agent key: an Ed25519 private key (PKCS#8 PEM) paired with the GitHub bridge,
 * which signs for the session tokens the bridge accepts for repository access and its Board
 * gateway. It never leaves the machine. Bootstrap creates it empty; `pnpm factory setup` pairs
 * the machine and writes it; `pnpm factory pair rotate` replaces it.
 */
export const AGENT_KEY_FILE = "reviewer/agent-key";

/**
 * The legacy reviewer access key the GitHub bridge accepts while its `REVIEWER_ACCESS_KEY` is set.
 * Bootstrap creates it empty; `pnpm factory bridge-access` (or `setup --legacy-key`) generates it.
 * The reviewer uses it only while this machine is not paired.
 */
export const BRIDGE_KEY_FILE = "reviewer/bridge-key";

const REPOSITORY_ACCESS_PATH = "/api/github/repository-access";
/** The bridge's Board gateway, as the reviewer derives it from the bridge origin. */
const BOARD_GATEWAY_PATH = "/api/board-gateway";
/** The profile the bridge's own admissions write as, and the one the gateway gives the reviewer. */
const BRIDGE_PRODUCER_PROFILE = "github-bridge";
const REVIEWER_PROFILE = "reviewer";

const SECRET_MODE = 0o400;
const PRIVATE_DIR_MODE = 0o700;

function ensurePrivateDir(path: string): void {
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

/** Replaces a 0400 secret file: removed first, then written exclusively, never widened in place. */
function replaceSecret(path: string, contents: string): void {
  if (existsSync(path)) unlinkSync(path);
  writeSecret(path, contents);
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

/**
 * The settings Compose will use: the generated `.env`, with defaults for keys added after
 * older bootstraps. Compose prefers shell-exported variables over `.env`, so any exported
 * value that disagrees is refused: it would build or run the reviewer with settings the
 * factory's own checks and preflights never saw.
 */
export function loadComposeSettings(
  envFile: string,
  env: NodeJS.ProcessEnv = process.env,
): ComposeSettings {
  const values = readComposeSettings(envFile);
  if (!values.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  const settings = {
    REVIEWER_UID: IMAGE_NODE_ID,
    REVIEWER_GID: IMAGE_NODE_ID,
    ...values,
  } as ComposeSettings;
  const overrides = Object.entries(settings)
    .filter(([key, value]) => env[key] !== undefined && env[key] !== value)
    .map(([key, value]) => `${key}=${env[key]} (.env: ${value})`);
  if (overrides.length > 0) {
    throw new Error(
      `Exported shell variables override ${envFile}: ${overrides.join(", ")}. ` +
        "Compose would use them instead of the bootstrapped settings; unset them, or change settings with `pnpm factory bootstrap`.",
    );
  }
  checkReviewerIds(settings.REVIEWER_UID, settings.REVIEWER_GID);
  return settings;
}

function writeComposeSettings(envFile: string, settings: ComposeSettings): void {
  const lines = [
    "# Generated by `pnpm factory bootstrap`. Non-secret Compose settings only.",
    ...Object.entries(settings)
      .filter(([key]) => !(RETIRED_SETTINGS as readonly string[]).includes(key))
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${value}`),
  ];
  writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600 });
}

/**
 * Provisions local runtime credentials once, then leaves them untouched. Provider logins are
 * not here at all: they belong to the model endpoint, which runs outside this project.
 */
export function bootstrapState(options: BootstrapOptions): BootstrapResult {
  const { stateDir, envFile } = options;
  const ids = reviewerIds(options.host ?? currentHost());
  ensurePrivateDir(stateDir);
  ensurePrivateDir(join(stateDir, "reviewer"));

  const paths = Object.values(SECRET_FILES).map((file) => join(stateDir, file));
  const present = paths.filter((path) => existsSync(path));
  if (present.length > 0 && present.length < paths.length) {
    throw new Error(
      `Partial credential state in ${stateDir}; restore the missing files or move the directory aside.`,
    );
  }

  const created = present.length === 0;
  if (created) writeSecret(join(stateDir, SECRET_FILES.reviewerEveKey), `${newKey()}\n`);
  for (const file of [MODEL_KEY_FILE, AGENT_KEY_FILE, BRIDGE_KEY_FILE]) {
    const path = join(stateDir, file);
    if (!existsSync(path)) writeSecret(path, "");
  }

  const previous = readComposeSettings(envFile);
  const settings: ComposeSettings = {
    FACTORY_STATE_DIR: stateDir,
    REVIEWER_MODEL: options.reviewerModel ?? previous.REVIEWER_MODEL ?? "gpt-6.2-sol",
    REVIEWER_PORT: options.reviewerPort ?? previous.REVIEWER_PORT ?? "3002",
    REVIEWER_UID: ids.uid,
    REVIEWER_GID: ids.gid,
  };
  for (const key of [...BOARD_SETTINGS, "GITHUB_BRIDGE_URL", "MODEL_ENDPOINT_URL"] as const) {
    const value = previous[key];
    if (value) settings[key] = value;
  }
  writeComposeSettings(envFile, settings);
  return { created, stateDir, envFile, settings };
}

/** A principal ID (`<where>:<who>`), optionally naming the bridge producer profile. */
const BRIDGE_PRINCIPAL = /^([a-z]+:[^\s+]+)(\+github-bridge)?$/;

export interface BoardSetup {
  envFile: string;
  channel: string;
  /** The bridge's principal, or its bridge producer actor `<principal>+github-bridge`. */
  producer: string;
}

/**
 * Points the reviewer at its review channel and the bridge producer actor it trusts. Writes
 * non-secret settings only: the reviewer reaches Board through the bridge's Board gateway with
 * its reviewer access key, so an old reviewer Board token and the Board team and name settings
 * older setups wrote are removed. Needs a bootstrapped state directory.
 */
export function configureBoard(setup: BoardSetup): {
  trustedProducer: string;
  removedBoardToken: boolean;
} {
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
  const tokenPath = join(previous.FACTORY_STATE_DIR, RETIRED_BOARD_TOKEN_FILE);
  const removedBoardToken = existsSync(tokenPath);
  if (removedBoardToken) unlinkSync(tokenPath);
  const trustedProducer = `${principal}+${BRIDGE_PRODUCER_PROFILE}`;
  const settings = { ...previous } as ComposeSettings & Record<string, string>;
  settings.BOARD_REVIEW_CHANNEL = setup.channel;
  settings.BOARD_TRUSTED_PRODUCER = trustedProducer;
  writeComposeSettings(setup.envFile, settings);
  return { trustedProducer, removedBoardToken };
}

/**
 * Preflight for `pnpm factory up`: the reviewer needs the model endpoint URL and its client key,
 * the bridge URL and a credential for it (this machine's paired agent key, or the legacy reviewer
 * access key) for repository access and the Board gateway, and the state directory must hold no
 * old reviewer Board token. Names what is missing and the command that fixes it; never prints a
 * key.
 */
export function checkReviewerStartable(settings: ComposeSettings): void {
  const modelProblems: string[] = [];
  if (!settings.MODEL_ENDPOINT_URL) modelProblems.push("MODEL_ENDPOINT_URL is not set");
  const modelKeyPath = join(settings.FACTORY_STATE_DIR, MODEL_KEY_FILE);
  if (!existsSync(modelKeyPath) || readFileSync(modelKeyPath, "utf8").trim() === "") {
    modelProblems.push(`the model endpoint key (${modelKeyPath}) is missing or empty`);
  }
  if (modelProblems.length > 0) {
    throw new Error(
      `Cannot start the reviewer: ${modelProblems.join(" and ")}. Run \`pnpm factory model-endpoint --url <endpoint URL> --key-file <client key file>\` (docs/setup.md), then \`pnpm factory up\`.`,
    );
  }
  const problems: string[] = [];
  if (!settings.GITHUB_BRIDGE_URL) problems.push("GITHUB_BRIDGE_URL is not set");
  if (!isPaired(settings) && !hasLegacyKey(settings)) {
    problems.push(
      `this machine is not paired with the bridge (${join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE)} is missing or empty)`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `Cannot start the reviewer: ${problems.join(" and ")}. Run \`pnpm factory setup\` to pair it with a pairing code (docs/setup.md), then \`pnpm factory up\`.`,
    );
  }
  const tokenPath = join(settings.FACTORY_STATE_DIR, RETIRED_BOARD_TOKEN_FILE);
  if (existsSync(tokenPath)) {
    throw new Error(
      `An old reviewer Board token is still in ${tokenPath}; the reviewer reaches Board through the bridge's Board gateway now. Run \`pnpm factory board-setup\` to remove it, then \`pnpm factory up\`.`,
    );
  }
}

/** Whether this machine holds a paired agent key. */
export function isPaired(settings: Pick<ComposeSettings, "FACTORY_STATE_DIR">): boolean {
  return hasContent(join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE));
}

/** Whether this machine holds the legacy reviewer access key. */
export function hasLegacyKey(settings: Pick<ComposeSettings, "FACTORY_STATE_DIR">): boolean {
  return hasContent(join(settings.FACTORY_STATE_DIR, BRIDGE_KEY_FILE));
}

function hasContent(path: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8").trim() !== "";
}

/**
 * Stores this machine's agent key (0400), replacing any earlier one. The key is never printed or
 * written anywhere else.
 */
export function storeAgentKey(stateDir: string, pem: string): string {
  ensurePrivateDir(join(stateDir, "reviewer"));
  const path = join(stateDir, AGENT_KEY_FILE);
  replaceSecret(path, pem.endsWith("\n") ? pem : `${pem}\n`);
  return path;
}

export interface BridgeAccessSetup {
  envFile: string;
  /** The bridge's production domain or its repository-access URL. */
  url: string;
  /** Replace an existing key (the bridge's `REVIEWER_ACCESS_KEY` must then be updated too). */
  rotate?: boolean;
  /**
   * Make the legacy reviewer access key when there is none; true by default. Setup's pairing
   * passes false: a paired machine needs no shared key.
   */
  legacyKey?: boolean;
}

/**
 * Points the reviewer at the bridge (its repository-access route; the reviewer derives the Board
 * gateway from the same origin) and makes sure it has a reviewer
 * access key (random, 0400, generated once; kept unless rotating, since the bridge holds a copy).
 * The key is never printed or written to `.env`.
 */
export function configureBridgeAccess(setup: BridgeAccessSetup): {
  url: string;
  /** The Board gateway the reviewer derives from the same origin. */
  gatewayUrl: string;
  generated: boolean;
  /** The actor the reviewer writes as, once `board-setup` named the bridge producer. */
  reviewerActor?: string;
} {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  let url: URL;
  try {
    url = new URL(setup.url);
  } catch {
    throw new Error(`Invalid bridge URL "${setup.url}".`);
  }
  if (url.protocol !== "https:" || url.search || url.hash || url.username) {
    throw new Error(
      "The bridge URL must be a plain https:// URL of the bridge's production domain.",
    );
  }
  if (url.pathname === "/" || url.pathname === "") url.pathname = REPOSITORY_ACCESS_PATH;
  if (url.pathname !== REPOSITORY_ACCESS_PATH) {
    throw new Error(
      `The bridge URL must be the production domain or its ${REPOSITORY_ACCESS_PATH} route.`,
    );
  }
  ensurePrivateDir(join(previous.FACTORY_STATE_DIR, "reviewer"));
  const keyPath = join(previous.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
  const existing = existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "";
  const generated = setup.rotate === true || (existing === "" && setup.legacyKey !== false);
  if (generated) replaceSecret(keyPath, `${newKey()}\n`);
  const settings = { ...previous } as ComposeSettings;
  settings.GITHUB_BRIDGE_URL = url.toString();
  writeComposeSettings(setup.envFile, settings);
  const principal = settings.BOARD_TRUSTED_PRODUCER?.split("+")[0];
  return {
    url: url.toString(),
    gatewayUrl: `${url.origin}${BOARD_GATEWAY_PATH}`,
    generated,
    ...(principal ? { reviewerActor: `${principal}+${REVIEWER_PROFILE}` } : {}),
  };
}

/** Docker's alias for the machine that runs the reviewer container (see `extra_hosts` in Compose). */
const SAME_MACHINE_HOST = "host.docker.internal";

export interface ModelEndpointSetup {
  envFile: string;
  /** The OpenAI-compatible base URL, such as https://models.example.com/v1. */
  url: string;
  /** The file holding the client key the model endpoint issued for the reviewer. */
  keyFile: string;
}

/**
 * Points the reviewer at an OpenAI-compatible model endpoint that runs outside this project, and
 * copies the client key it issued into the state directory (0400). The key is never printed or
 * written to `.env`. Plain HTTP is accepted only for an endpoint on the same machine
 * (`host.docker.internal`), so the key never crosses a real network in clear text.
 */
export function configureModelEndpoint(setup: ModelEndpointSetup): { url: string } {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  let url: URL;
  try {
    url = new URL(setup.url);
  } catch {
    throw new Error(`Invalid model endpoint URL "${setup.url}".`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
    throw new Error("The model endpoint URL must be a plain http:// or https:// base URL.");
  }
  if (url.username || url.password) {
    throw new Error(
      "The model endpoint URL must not carry credentials; pass the client key with --key-file.",
    );
  }
  if (url.protocol === "http:" && url.hostname.toLowerCase() !== SAME_MACHINE_HOST) {
    throw new Error(
      `Plain http:// is accepted only for an endpoint on the same machine (${SAME_MACHINE_HOST}), not ${url.hostname}; use https:// so the key is never sent in clear text.`,
    );
  }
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
  ensurePrivateDir(join(previous.FACTORY_STATE_DIR, "reviewer"));
  replaceSecret(join(previous.FACTORY_STATE_DIR, MODEL_KEY_FILE), `${key}\n`);
  const base = url.toString().replace(/\/+$/, "");
  const settings = { ...previous } as ComposeSettings;
  settings.MODEL_ENDPOINT_URL = base;
  writeComposeSettings(setup.envFile, settings);
  return { url: base };
}
