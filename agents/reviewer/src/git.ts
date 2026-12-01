import { spawn } from "node:child_process";

/** Git refused the remote's credential: a fresh capability may fix it. */
export class GitAuthFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitAuthFailure";
  }
}

export class GitFailure extends Error {
  readonly exitCode: number | null;

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = "GitFailure";
    this.exitCode = exitCode;
  }
}

export interface GitOptions {
  /** `--git-dir` the command works on; omit for commands that take their own. */
  gitDir?: string;
  /** Extra configuration for this one command only (never written to any config file). */
  config?: Record<string, string>;
  signal?: AbortSignal;
  /** Output beyond this many bytes is cut and reported as `truncated`. */
  maxBytes?: number;
  timeoutMs?: number;
  /** Exit codes that are answers rather than failures (`git grep` exits 1 for no match). */
  okExitCodes?: number[];
  /** Values that must never appear in an error message, such as a credential. */
  redact?: string[];
}

export interface GitResult {
  stdout: Buffer;
  truncated: boolean;
  exitCode: number;
}

/**
 * Configuration every reviewer git command runs with: no hooks, no credential helpers or prompts,
 * no system or user configuration, no submodules, objects checked on fetch, no automatic garbage
 * collection (a snapshot's objects must outlive the refs that fetched them), and only the
 * transports the factory uses. Nothing here executes code from the reviewed repository: the
 * reviewer never checks files out, so filters, attributes and hooks in it never run.
 */
const HARDENED: Record<string, string> = {
  "core.hooksPath": "/dev/null",
  "core.fsmonitor": "false",
  "credential.helper": "",
  "protocol.allow": "never",
  "protocol.https.allow": "always",
  "fetch.recurseSubmodules": "false",
  "submodule.recurse": "false",
  "transfer.fsckObjects": "true",
  "gc.auto": "0",
  "maintenance.auto": "false",
  "advice.detachedHead": "false",
};

/**
 * Environment variables that would make git print requests (and their headers) or read other
 * configuration, and the reviewer's Board connection (`BOARD_TOKEN` holds the reviewer access key).
 */
const STRIPPED = /^(GIT_|BOARD_|SSH_ASKPASS$|XDG_CONFIG_HOME$)/;

function environment(config: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!STRIPPED.test(name)) env[name] = value;
  }
  const entries = Object.entries({ ...HARDENED, ...config });
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_CONFIG_COUNT: String(entries.length),
    LC_ALL: "C",
  });
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

const AUTH_REFUSED =
  /authentication failed|could not read username|HTTP 401|HTTP 403|returned error: 40[13]|terminal prompts disabled/i;

const redacted = (text: string, values: string[]) =>
  values.reduce((out, value) => (value ? out.split(value).join("[redacted]") : out), text);

/**
 * Runs git with arguments as an array (never through a shell), the hardened configuration above
 * and per-command configuration passed through the environment, so a credential header is never
 * written to a config file or shown on a command line.
 */
export function git(args: string[], options: GitOptions = {}): Promise<GitResult> {
  const fullArgs = options.gitDir ? [`--git-dir=${options.gitDir}`, ...args] : args;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const redact = options.redact ?? [];
  return new Promise((resolve, reject) => {
    const child = spawn("git", fullArgs, {
      env: environment(options.config ?? {}),
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.signal ? { signal: options.signal } : {}),
      timeout: options.timeoutMs ?? 120_000,
    });
    const out: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        out.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        child.kill();
        return;
      }
      out.push(chunk);
      size += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on("error", (error) => reject(new GitFailure(redacted(error.message, redact), null)));
    child.on("close", (code) => {
      const exitCode = code ?? -1;
      if (truncated || exitCode === 0 || options.okExitCodes?.includes(exitCode)) {
        resolve({ stdout: Buffer.concat(out), truncated, exitCode });
        return;
      }
      const said = redacted(stderr.trim().split("\n").slice(-3).join(" "), redact).slice(0, 400);
      const command = `git ${args[0] ?? ""}`;
      reject(
        AUTH_REFUSED.test(stderr)
          ? new GitAuthFailure(`${command} was refused by the remote: ${said}`)
          : new GitFailure(`${command} failed (${exitCode}): ${said}`, code),
      );
    });
  });
}
