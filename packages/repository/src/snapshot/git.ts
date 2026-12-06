import { spawn } from "node:child_process";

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

export class GitRemoteObjectMissing extends GitFailure {
  constructor(message: string, exitCode: number | null) {
    super(message, exitCode);
    this.name = "GitRemoteObjectMissing";
  }
}

export class GitNotRepository extends GitFailure {
  constructor(message: string, exitCode: number | null) {
    super(message, exitCode);
    this.name = "GitNotRepository";
  }
}

export interface GitOptions {
  gitDir?: string;
  config?: Record<string, string>;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  okExitCodes?: number[];
  redact?: string[];
  input?: string;
}

export interface GitResult {
  stdout: Buffer;
  truncated: boolean;
  exitCode: number;
}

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

const STRIPPED = /^(GIT_|BOARD_|HUB_|MACHINE_KEY|SSH_ASKPASS$|XDG_CONFIG_HOME$)/;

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

const REMOTE_OBJECT_MISSING =
  /couldn't find remote ref|not our ref|unadvertised object|no such remote ref/i;

const NOT_REPOSITORY = /not a git repository/i;

const redacted = (text: string, values: string[]) =>
  values.reduce((out, value) => (value ? out.split(value).join("[redacted]") : out), text);

function failure(
  stderr: string,
  command: string,
  said: string,
  exitCode: number,
  code: number | null,
): Error {
  if (AUTH_REFUSED.test(stderr)) {
    return new GitAuthFailure(`${command} was refused by the remote: ${said}`);
  }
  const message = `${command} failed (${exitCode}): ${said}`;
  if (code !== null && REMOTE_OBJECT_MISSING.test(stderr)) {
    return new GitRemoteObjectMissing(message, code);
  }
  if (code !== null && NOT_REPOSITORY.test(stderr)) return new GitNotRepository(message, code);
  return new GitFailure(message, code);
}

export function git(args: string[], options: GitOptions = {}): Promise<GitResult> {
  const fullArgs = options.gitDir ? [`--git-dir=${options.gitDir}`, ...args] : args;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const redact = options.redact ?? [];
  return new Promise((resolve, reject) => {
    const child = spawn("git", fullArgs, {
      env: environment(options.config ?? {}),
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.signal ? { signal: options.signal } : {}),
      timeout: options.timeoutMs ?? 120_000,
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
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
      reject(failure(stderr, command, said, exitCode, code));
    });
  });
}
