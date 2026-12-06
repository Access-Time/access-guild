import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runChecked } from "./child-process.ts";

const HUB_DIR = resolve(import.meta.dirname, "../../hub");
const INSTANCE_NAME = "access-guild-acceptance";
const STARTUP_MS = 60_000;

const convexPackage = dirname(
  createRequire(join(HUB_DIR, "package.json")).resolve("convex/package.json"),
);
const convexVersion = (
  JSON.parse(readFileSync(join(convexPackage, "package.json"), "utf8")) as { version: string }
).version;

export interface LocalConvex {
  url: string;
  siteUrl: string;
  convex(args: readonly string[], input?: string): Promise<string>;
  deploy(): Promise<void>;
  setEnv(variables: Readonly<Record<string, string>>): Promise<void>;
  run<T>(name: string, args: object): Promise<T>;
  documents<T>(table: string): Promise<T[]>;
  close(): Promise<void>;
}

const RELEASE_ASSETS: Record<string, string> = {
  "darwin-arm64": "convex-local-backend-aarch64-apple-darwin.zip",
  "darwin-x64": "convex-local-backend-x86_64-apple-darwin.zip",
  "linux-arm64": "convex-local-backend-aarch64-unknown-linux-gnu.zip",
  "linux-x64": "convex-local-backend-x86_64-unknown-linux-gnu.zip",
};

async function latestBackendVersion(): Promise<string> {
  const response = await fetch("https://version.convex.dev/v1/local_backend_version", {
    headers: { "Convex-Client": `npm-cli-${convexVersion}` },
  });
  if (!response.ok) throw new Error(`version.convex.dev answered ${response.status}`);
  const { version } = (await response.json()) as { version?: string };
  if (!version) throw new Error("version.convex.dev gave no local backend version");
  return version;
}

export async function localBackendBinary(): Promise<string> {
  const asset = RELEASE_ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`no Convex local backend for ${process.platform}-${process.arch}`);
  const version = await latestBackendVersion();
  const dir = join(homedir(), ".cache", "convex", "binaries", version);
  const binary = join(dir, "convex-local-backend");
  if (existsSync(binary)) return binary;
  const url = `https://github.com/convex/convex-backend/releases/download/${version}/${asset}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  mkdirSync(dir, { recursive: true });
  const zip = join(dir, asset);
  writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
  await runChecked("unzip", ["-o", "-q", zip, "-d", dir]);
  chmodSync(binary, 0o755);
  return binary;
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolvePort(address.port);
        else reject(new Error("no free port"));
      });
    });
  });
}

async function waitForBackend(url: string, backend: ChildProcess): Promise<void> {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (backend.exitCode !== null) {
      throw new Error(`the local backend exited with code ${backend.exitCode}`);
    }
    try {
      const response = await fetch(`${url}/instance_name`);
      if (response.ok && (await response.text()) === INSTANCE_NAME) return;
    } catch {}
    await new Promise((wait) => setTimeout(wait, 250));
  }
  throw new Error(`the local backend did not answer at ${url} within ${STARTUP_MS / 1000}s`);
}

export async function startLocalConvex(options: {
  dir: string;
  clientHost: string;
  bindHost: string;
}): Promise<LocalConvex> {
  const binary = await localBackendBinary();
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const instanceSecret = randomBytes(32).toString("hex");
  const adminKey = (
    await runChecked(binary, [
      "keygen",
      "admin-key",
      "--instance-name",
      INSTANCE_NAME,
      "--instance-secret",
      instanceSecret,
    ])
  ).trim();
  const [port, sitePort] = [await freePort(), await freePort()];
  const log = openSync(join(options.dir, "backend.log"), "a");
  const backend = spawn(
    binary,
    [
      "--instance-name",
      INSTANCE_NAME,
      "--instance-secret",
      instanceSecret,
      "--interface",
      options.bindHost,
      "--port",
      String(port),
      "--site-proxy-port",
      String(sitePort),
      "--convex-origin",
      `http://${options.clientHost}:${port}`,
      "--convex-site",
      `http://${options.clientHost}:${sitePort}`,
      "--local-storage",
      join(options.dir, "storage"),
      "--disable-beacon",
      join(options.dir, "backend.sqlite3"),
    ],
    { cwd: options.dir, stdio: ["ignore", log, log] },
  );
  const url = `http://127.0.0.1:${port}`;
  const close = async () => {
    if (backend.exitCode !== null) return;
    const exited = new Promise((done) => backend.once("exit", done));
    backend.kill("SIGTERM");
    await exited;
  };
  try {
    await waitForBackend(url, backend);
  } catch (error) {
    await close();
    throw error;
  }

  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("CONVEX_")),
  );
  env.CONVEX_SELF_HOSTED_URL = url;
  env.CONVEX_SELF_HOSTED_ADMIN_KEY = adminKey;
  const convex = (args: readonly string[], input?: string) =>
    runChecked(process.execPath, [join(convexPackage, "bin", "main.js"), ...args], {
      cwd: HUB_DIR,
      env,
      ...(input === undefined ? {} : { input }),
      redact: [adminKey, instanceSecret],
    });

  return {
    url,
    siteUrl: `http://127.0.0.1:${sitePort}`,
    convex,
    async deploy() {
      await convex(["deploy", "--typecheck", "disable", "--codegen", "disable"]);
    },
    async setEnv(variables) {
      for (const [name, value] of Object.entries(variables)) {
        await convex(["env", "set", name], value);
      }
    },
    async run<T>(name: string, args: object) {
      return JSON.parse(await convex(["run", name, JSON.stringify(args)])) as T;
    },
    async documents<T>(table: string) {
      const output = await convex(["data", table, "--format", "jsonl", "--limit", "1000"]);
      return output
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line) as T);
    },
    close,
  };
}
