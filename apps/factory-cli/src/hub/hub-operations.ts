import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

export const DEFAULT_DEPLOY_KEY_FILE = join(homedir(), ".access-guild", "convex-deploy-key");

export interface ConvexCli {
  script: string;
  cwd: string;
}

export interface HubOperationDeps {
  convex: ConvexCli;
  env: NodeJS.ProcessEnv;
  say(line: string): void;
}

export interface HubEnvironmentOptions {
  appId: string;
  privateKeyFile: string;
  webhookSecretFile: string;
  allowedRepositories: string;
  githubApiUrl?: string;
  deployKeyFile: string;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REDACTED = "[redacted]";

export async function deployHub(
  options: { deployKeyFile: string },
  deps: HubOperationDeps,
): Promise<boolean> {
  const deployKey = readSecretFile(options.deployKeyFile, "Convex deploy key");
  const status = await runConvex(deps, { args: ["deploy"], deployKey, secrets: [deployKey] });
  deps.say(status === 0 ? "✓ Deployed the hub." : `✗ The hub deploy failed (exit ${status}).`);
  return status === 0;
}

export async function setHubEnvironment(
  options: HubEnvironmentOptions,
  deps: HubOperationDeps,
): Promise<boolean> {
  const variables = hubVariables(options);
  const deployKey = readSecretFile(options.deployKeyFile, "Convex deploy key");
  const secrets = [deployKey, ...variables.filter((v) => v.secret).map((v) => v.value)];
  const set: string[] = [];
  for (const { name, value } of variables) {
    const status = await runConvex(deps, {
      args: ["env", "set", name],
      input: value,
      deployKey,
      secrets,
    });
    if (status !== 0) {
      deps.say(
        `✗ ${name} was not set (exit ${status}). Set before it: ${set.length > 0 ? set.join(", ") : "none"}.`,
      );
      return false;
    }
    set.push(name);
  }
  deps.say(`✓ Set ${set.join(", ")} on the hub (values not shown).`);
  return true;
}

interface HubVariable {
  name: string;
  value: string;
  secret: boolean;
}

function hubVariables(options: HubEnvironmentOptions): HubVariable[] {
  if (!/^[1-9]\d*$/.test(options.appId)) {
    throw new Error(`--app-id must be the GitHub App's numeric id (got "${options.appId}").`);
  }
  const repositories = options.allowedRepositories.split(",").map((entry) => entry.trim());
  if (options.allowedRepositories.trim() === "") {
    throw new Error("--allowed-repositories needs at least one owner/name.");
  }
  const malformed = repositories.find((entry) => !REPOSITORY.test(entry));
  if (malformed !== undefined) {
    throw new Error(
      `--allowed-repositories takes owner/name entries, comma-separated (got "${malformed}").`,
    );
  }
  if (options.githubApiUrl !== undefined && !options.githubApiUrl.startsWith("https://")) {
    throw new Error("--github-api-url must be an https:// URL.");
  }
  const privateKey = readSecretFile(options.privateKeyFile, "GitHub App private key");
  if (
    !/^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----$/.test(
      privateKey,
    )
  ) {
    throw new Error(
      `The GitHub App private key file ${resolve(options.privateKeyFile)} does not hold a PEM private key.`,
    );
  }
  return [
    { name: "GITHUB_APP_ID", value: options.appId, secret: false },
    { name: "GITHUB_APP_PRIVATE_KEY", value: privateKey, secret: true },
    {
      name: "GITHUB_WEBHOOK_SECRET",
      value: readSecretFile(options.webhookSecretFile, "webhook secret"),
      secret: true,
    },
    { name: "GITHUB_ALLOWED_REPOSITORIES", value: repositories.join(","), secret: false },
    ...(options.githubApiUrl === undefined
      ? []
      : [{ name: "GITHUB_API_URL", value: options.githubApiUrl, secret: false }]),
  ];
}

function readSecretFile(file: string, label: string): string {
  const path = resolve(file);
  let value: string;
  try {
    if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
      throw new Error(
        `The ${label} file ${path} is readable by other users; run \`chmod 600 ${path}\`.`,
      );
    }
    value = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`No ${label} file at ${path}.`);
    }
    throw error;
  }
  if (value === "") throw new Error(`The ${label} file ${path} is empty.`);
  return value;
}

interface ConvexRun {
  args: string[];
  input?: string;
  deployKey: string;
  secrets: readonly string[];
}

function runConvex(deps: HubOperationDeps, run: ConvexRun): Promise<number> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(deps.env).filter(([name]) => !name.startsWith("CONVEX_")),
  );
  env.CONVEX_DEPLOY_KEY = run.deployKey;
  const redact = redactor(run.secrets);
  return new Promise((resolveStatus, reject) => {
    const child = spawn(process.execPath, [deps.convex.script, ...run.args], {
      cwd: deps.convex.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => deps.say(redact(line)));
    }
    child.on("error", reject);
    child.on("close", (status) => resolveStatus(status ?? 1));
    child.stdin.end(run.input ?? "");
  });
}

function redactor(secrets: readonly string[]): (line: string) => string {
  const parts = secrets
    .flatMap((secret) => [secret, ...secret.split("\n")])
    .map((part) => part.trim())
    .filter((part) => part.length >= 8 && !part.startsWith("-----"))
    .sort((a, b) => b.length - a.length);
  return (line) => parts.reduce((text, part) => text.replaceAll(part, REDACTED), line);
}
