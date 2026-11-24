import { randomBytes, randomUUID } from "node:crypto";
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
  PROXY_AUTH_VOLUME: string;
  REVIEWER_MODEL: string;
  REVIEWER_PORT: string;
  /** Local diagnostic evidence retention in days. Board and provider retention are separate. */
  DIAGNOSTIC_RETENTION_DAYS: string;
  /** Host uid/gid the reviewer's `node` user is built with, so it can read its 0400 secrets. */
  REVIEWER_UID: string;
  REVIEWER_GID: string;
  /** Board review work, set by `pnpm factory board-setup`; absent leaves the Board worker off. */
  BOARD_TEAM?: string;
  BOARD_NAME?: string;
  BOARD_REVIEW_CHANNEL?: string;
  BOARD_TRUSTED_PRODUCER?: string;
  /** Review deadline in minutes: a review task's execution budget; the reviewer defaults to 20. */
  REVIEW_DEADLINE_MINUTES?: string;
  /** The bridge's repository-access URL, set by `pnpm factory bridge-access`. */
  GITHUB_BRIDGE_URL?: string;
}

const BOARD_SETTINGS = [
  "BOARD_TEAM",
  "BOARD_NAME",
  "BOARD_REVIEW_CHANNEL",
  "BOARD_TRUSTED_PRODUCER",
] as const;

export const DEFAULT_RETENTION_DAYS = "30";
/** The `node` user's ids in the reviewer base image. */
export const IMAGE_NODE_ID = "1000";

const POSITIVE_WHOLE_NUMBER = /^[1-9]\d*$/;

function checkRetentionDays(days: string): void {
  if (!POSITIVE_WHOLE_NUMBER.test(days)) {
    throw new Error(
      `Diagnostic retention must be a positive whole number of days (got "${days}").`,
    );
  }
}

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
    SECRET_FILES.reviewerProxyKey,
    SECRET_FILES.reviewerEveKey,
    BOARD_TOKEN_FILE,
    BRIDGE_KEY_FILE,
  ]) {
    const path = join(settings.FACTORY_STATE_DIR, file);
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
  proxyAuthVolume?: string;
  reviewerModel?: string;
  reviewerPort?: string;
  retentionDays?: string;
  /** Defaults to the current process's host account. */
  host?: HostUser;
}

export interface BootstrapResult {
  created: boolean;
  stateDir: string;
  envFile: string;
  settings: ComposeSettings;
}

export const DEFAULT_PROXY_AUTH_VOLUME = "access-guild-factory_proxy-auth";
export const PROXY_AUTH_DIR = "/root/.cli-proxy-api";

/** Credential files relative to the state directory; Compose mounts these paths. */
export const SECRET_FILES = {
  proxyConfig: "proxy/config.yaml",
  reviewerProxyKey: "reviewer/proxy-key",
  reviewerEveKey: "reviewer/eve-key",
} as const;

/**
 * The reviewer's Board credential: a token Vercel's API accepts for the team, set by
 * `pnpm factory board-setup`. Bootstrap creates it empty (Compose needs the file); empty means
 * not provisioned, and the reviewer refuses to run its Board worker with it.
 */
export const BOARD_TOKEN_FILE = "reviewer/board-token";

/**
 * The reviewer access key the GitHub bridge accepts for repository access (`REVIEWER_ACCESS_KEY`
 * in the bridge's Vercel project). Bootstrap creates it empty; `pnpm factory bridge-access`
 * generates it.
 */
export const BRIDGE_KEY_FILE = "reviewer/bridge-key";

const REPOSITORY_ACCESS_PATH = "/api/github/repository-access";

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

function proxyConfig(clientKey: string): string {
  // JSON is valid YAML; fields follow the pinned CLIProxyAPI v8 schema.
  const settings = {
    "config-version": 8,
    server: { host: "0.0.0.0", port: 8317, "server-id": randomUUID() },
    oauth: { "auth-dir": PROXY_AUTH_DIR },
    access: { "api-keys": [clientKey] },
    management: { "allow-remote": false, "secret-key": "", "disable-control-panel": true },
    routing: { retry: { "request-retry": 0, "max-retry-interval": 1 } },
    observability: { logs: { debug: false, "logging-to-file": false, "request-log": false } },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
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
 * factory's own checks, retention and preflights never saw.
 */
export function loadComposeSettings(
  envFile: string,
  env: NodeJS.ProcessEnv = process.env,
): ComposeSettings {
  const values = readComposeSettings(envFile);
  if (!values.FACTORY_STATE_DIR || !values.PROXY_AUTH_VOLUME) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  const settings = {
    DIAGNOSTIC_RETENTION_DAYS: DEFAULT_RETENTION_DAYS,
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
  checkRetentionDays(settings.DIAGNOSTIC_RETENTION_DAYS);
  return settings;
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

/**
 * Provisions local runtime credentials once, then leaves them untouched. Provider
 * OAuth tokens are not created here: they live in the proxy auth volume and are
 * added by the separate interactive provider login.
 */
export function bootstrapState(options: BootstrapOptions): BootstrapResult {
  const { stateDir, envFile } = options;
  const ids = reviewerIds(options.host ?? currentHost());
  if (options.retentionDays !== undefined) checkRetentionDays(options.retentionDays);
  ensurePrivateDir(stateDir);
  ensurePrivateDir(join(stateDir, "proxy"));
  ensurePrivateDir(join(stateDir, "reviewer"));

  const paths = Object.values(SECRET_FILES).map((file) => join(stateDir, file));
  const present = paths.filter((path) => existsSync(path));
  if (present.length > 0 && present.length < paths.length) {
    throw new Error(
      `Partial credential state in ${stateDir}; restore the missing files or move the directory aside.`,
    );
  }

  const created = present.length === 0;
  if (created) {
    const clientKey = newKey();
    writeSecret(join(stateDir, SECRET_FILES.proxyConfig), proxyConfig(clientKey));
    writeSecret(join(stateDir, SECRET_FILES.reviewerProxyKey), `${clientKey}\n`);
    writeSecret(join(stateDir, SECRET_FILES.reviewerEveKey), `${newKey()}\n`);
  }
  // Older state predates the Board credential; it starts empty until board-setup.
  const boardToken = join(stateDir, BOARD_TOKEN_FILE);
  if (!existsSync(boardToken)) writeSecret(boardToken, "");
  const bridgeKey = join(stateDir, BRIDGE_KEY_FILE);
  if (!existsSync(bridgeKey)) writeSecret(bridgeKey, "");

  const previous = readComposeSettings(envFile);
  const settings: ComposeSettings = {
    FACTORY_STATE_DIR: stateDir,
    PROXY_AUTH_VOLUME:
      options.proxyAuthVolume ?? previous.PROXY_AUTH_VOLUME ?? DEFAULT_PROXY_AUTH_VOLUME,
    REVIEWER_MODEL: options.reviewerModel ?? previous.REVIEWER_MODEL ?? "gpt-6.1-sol",
    REVIEWER_PORT: options.reviewerPort ?? previous.REVIEWER_PORT ?? "3002",
    DIAGNOSTIC_RETENTION_DAYS:
      options.retentionDays ?? previous.DIAGNOSTIC_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS,
    REVIEWER_UID: ids.uid,
    REVIEWER_GID: ids.gid,
  };
  for (const key of [...BOARD_SETTINGS, "GITHUB_BRIDGE_URL"] as const) {
    const value = previous[key];
    if (value) settings[key] = value;
  }
  writeComposeSettings(envFile, settings);
  return { created, stateDir, envFile, settings };
}

/** A principal or actor ID (`<where>:<who>`, optionally `+<profile>`), never a bare handle. */
const PRINCIPAL_OR_ACTOR = /^[a-z]+:[^\s+]+(\+[A-Za-z][A-Za-z0-9-]{0,31})?$/;

export interface BoardSetup {
  envFile: string;
  /** Vercel team (slug or id) whose board holds the review channel. */
  team: string;
  channel: string;
  /** Principal or actor ID of the bridge producer the reviewer accepts work from. */
  producer: string;
  boardName?: string;
  /** The Board credential; written to the state directory only, never to .env or output. */
  token: string;
}

/**
 * Points the reviewer at its review channel and trusted producer, and stores its Board
 * credential (mode 0400, replaced rather than widened). Needs a bootstrapped state directory.
 */
export function configureBoard(setup: BoardSetup): void {
  const previous = readComposeSettings(setup.envFile);
  if (!previous.FACTORY_STATE_DIR) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  if (!PRINCIPAL_OR_ACTOR.test(setup.producer)) {
    throw new Error(
      `The trusted producer must be a principal or actor ID such as vercel:project:<id>:production, not a handle (got "${setup.producer}").`,
    );
  }
  for (const [label, value] of [
    ["team", setup.team],
    ["channel", setup.channel],
  ] as const) {
    if (!/^[A-Za-z0-9_./-]+$/.test(value)) throw new Error(`Invalid Board ${label} "${value}".`);
  }
  const token = setup.token.trim();
  if (!token) throw new Error("The Board credential is empty.");
  ensurePrivateDir(join(previous.FACTORY_STATE_DIR, "reviewer"));
  replaceSecret(join(previous.FACTORY_STATE_DIR, BOARD_TOKEN_FILE), `${token}\n`);
  const settings = { ...previous } as ComposeSettings;
  settings.BOARD_TEAM = setup.team;
  settings.BOARD_REVIEW_CHANNEL = setup.channel;
  settings.BOARD_TRUSTED_PRODUCER = setup.producer;
  if (setup.boardName) settings.BOARD_NAME = setup.boardName;
  else delete settings.BOARD_NAME;
  writeComposeSettings(setup.envFile, settings);
}

export interface BridgeAccessSetup {
  envFile: string;
  /** The bridge's production domain or its repository-access URL. */
  url: string;
  /** Replace an existing key (the bridge's `REVIEWER_ACCESS_KEY` must then be updated too). */
  rotate?: boolean;
}

/**
 * Points the reviewer at the bridge's repository-access route and makes sure it has a reviewer
 * access key (random, 0400, generated once; kept unless rotating, since the bridge holds a copy).
 * The key is never printed or written to `.env`.
 */
export function configureBridgeAccess(setup: BridgeAccessSetup): {
  url: string;
  generated: boolean;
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
  const generated = setup.rotate === true || existing === "";
  if (generated) replaceSecret(keyPath, `${newKey()}\n`);
  const settings = { ...previous } as ComposeSettings;
  settings.GITHUB_BRIDGE_URL = url.toString();
  writeComposeSettings(setup.envFile, settings);
  return { url: url.toString(), generated };
}
