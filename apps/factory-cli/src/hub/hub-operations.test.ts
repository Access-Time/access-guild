import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { deployHub, type HubEnvironmentOptions, setHubEnvironment } from "./hub-operations.ts";

const FAKE_CONVEX = resolve(import.meta.dirname, "../../testing/fake-convex.ts");
const DEPLOY_KEY = "prod:happy-otter-123|eyJ2MiI6ImRlcGxveS1rZXktc2VjcmV0In0=";
const PRIVATE_KEY = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEAprivatekeybodyline1privatekeybodyline1privatekey",
  "Zm9vYmFycHJpdmF0ZWtleWJvZHlsaW5lMnByaXZhdGVrZXlib2R5bGluZTJwcml2",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const WEBHOOK_SECRET = "whsec-0123456789abcdef0123456789abcdef";

interface ChildRecord {
  args: string[];
  cwd: string;
  deployKey: string | undefined;
  convexSettings: string[];
  stdin: string;
}

let dir: string;
let hubDir: string;
let recordFile: string;
let deployKeyFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-hub-"));
  hubDir = realpathSync(mkdtempSync(join(tmpdir(), "factory-hub-app-")));
  recordFile = join(dir, "children.jsonl");
  deployKeyFile = secretFile("convex-deploy-key", `${DEPLOY_KEY}\n`);
});

function secretFile(name: string, contents: string, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, contents, { mode });
  return path;
}

function deps(env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  return {
    lines,
    output: () => lines.join("\n"),
    children: (): ChildRecord[] =>
      existsSync(recordFile)
        ? readFileSync(recordFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as ChildRecord)
        : [],
    deps: {
      convex: { script: FAKE_CONVEX, cwd: hubDir },
      env: { PATH: process.env.PATH, FAKE_CONVEX_RECORD: recordFile, ...env },
      say: (line: string) => lines.push(line),
    },
  };
}

describe("pnpm factory hub-deploy", () => {
  it("runs the Convex CLI's deploy in the hub, with the deploy key only in the child's CONVEX_DEPLOY_KEY", async () => {
    const run = deps({ CONVEX_DEPLOYMENT: "dev:someone-else", CONVEX_URL: "https://x.test" });

    const deployed = await deployHub({ deployKeyFile }, run.deps);

    expect(deployed).toBe(true);
    const [child] = run.children();
    expect(child?.args).toEqual(["deploy"]);
    expect(child?.cwd).toBe(hubDir);
    expect(child?.deployKey).toBe(DEPLOY_KEY);
    expect(child?.convexSettings).toEqual(["CONVEX_DEPLOY_KEY"]);
    expect(run.output()).toContain("fake convex deploy");
  });

  it("never prints the deploy key, even when the child prints it", async () => {
    const run = deps();

    await deployHub({ deployKeyFile }, run.deps);

    expect(run.output()).toContain("deploy key [redacted]");
    expect(run.output()).not.toContain(DEPLOY_KEY);
    expect(run.output()).not.toContain(DEPLOY_KEY.split("|")[1]);
  });

  it("reports a failed deploy", async () => {
    const run = deps({ FAKE_CONVEX_FAIL_ON: "deploy" });

    expect(await deployHub({ deployKeyFile }, run.deps)).toBe(false);
    expect(run.output()).toContain("the deployment refused the change");
  });

  it.each([
    [
      "a missing deploy key file",
      () => join(dir, "absent"),
      /No Convex deploy key file at .*absent/,
    ],
    [
      "an empty deploy key file",
      () => secretFile("empty", "\n"),
      /deploy key file .*empty is empty/,
    ],
    [
      "a deploy key file other users can read",
      () => secretFile("open", DEPLOY_KEY, 0o644),
      /readable by other users.*chmod 600/,
    ],
  ])("refuses %s and runs nothing", async (_, file, message) => {
    const run = deps();

    await expect(deployHub({ deployKeyFile: file() }, run.deps)).rejects.toThrow(message);
    expect(run.children()).toEqual([]);
  });
});

describe("pnpm factory hub-env", () => {
  const options = (extra: Partial<HubEnvironmentOptions> = {}): HubEnvironmentOptions => ({
    appId: "123456",
    privateKeyFile: secretFile("app.pem", `${PRIVATE_KEY}\n`),
    webhookSecretFile: secretFile("webhook-secret", `${WEBHOOK_SECRET}\n`),
    allowedRepositories: "access-time/app,access-time/api",
    deployKeyFile,
    ...extra,
  });

  it("sets each hub environment variable with its value on the child's standard input", async () => {
    const run = deps();

    expect(await setHubEnvironment(options(), run.deps)).toBe(true);

    const children = run.children();
    expect(children.map((child) => [child.args, child.stdin])).toEqual([
      [["env", "set", "GITHUB_APP_ID"], "123456"],
      [["env", "set", "GITHUB_APP_PRIVATE_KEY"], PRIVATE_KEY],
      [["env", "set", "GITHUB_WEBHOOK_SECRET"], WEBHOOK_SECRET],
      [["env", "set", "GITHUB_ALLOWED_REPOSITORIES"], "access-time/app,access-time/api"],
    ]);
    for (const child of children) {
      expect(child.cwd).toBe(hubDir);
      expect(child.deployKey).toBe(DEPLOY_KEY);
      expect(child.convexSettings).toEqual(["CONVEX_DEPLOY_KEY"]);
    }
  });

  it("accepts owner/* entries the hub accepts", async () => {
    const run = deps();

    expect(
      await setHubEnvironment(
        options({ allowedRepositories: "access-time/*, partner/one-repo" }),
        run.deps,
      ),
    ).toBe(true);

    expect(run.children().at(-1)).toMatchObject({
      args: ["env", "set", "GITHUB_ALLOWED_REPOSITORIES"],
      stdin: "access-time/*,partner/one-repo",
    });
  });

  it("sets GITHUB_API_URL only when it is given", async () => {
    const run = deps();

    await setHubEnvironment(
      options({ githubApiUrl: "https://github.example.test/api/v3" }),
      run.deps,
    );

    expect(run.children().at(-1)).toMatchObject({
      args: ["env", "set", "GITHUB_API_URL"],
      stdin: "https://github.example.test/api/v3",
    });
  });

  it("never prints a secret, even when the child prints the values it got", async () => {
    const run = deps();

    await setHubEnvironment(options(), run.deps);

    const output = run.output();
    expect(output).toContain("GITHUB_APP_PRIVATE_KEY");
    for (const secret of [DEPLOY_KEY, WEBHOOK_SECRET, ...PRIVATE_KEY.split("\n").slice(1, 3)]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("stdin 123456");
  });

  it("stops at the first variable the hub refuses, naming those it set", async () => {
    const run = deps({ FAKE_CONVEX_FAIL_ON: "GITHUB_WEBHOOK_SECRET" });

    expect(await setHubEnvironment(options(), run.deps)).toBe(false);

    expect(run.children()).toHaveLength(3);
    expect(run.output()).toMatch(
      /GITHUB_WEBHOOK_SECRET was not set.*GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY/s,
    );
  });

  it.each([
    [{ appId: "my-app" }, /--app-id/],
    [{ allowedRepositories: "" }, /--allowed-repositories/],
    [{ allowedRepositories: "access-time" }, /owner\/name/],
    [{ githubApiUrl: "http://github.example.test" }, /--github-api-url.*https/],
  ])("refuses %j before it runs any child", async (extra, message) => {
    const run = deps();

    await expect(setHubEnvironment(options(extra), run.deps)).rejects.toThrow(message);
    expect(run.children()).toEqual([]);
  });

  it("refuses unusable secret files before it runs any child, naming the file but no value", async () => {
    const run = deps();
    const notPem = secretFile("not.pem", `${WEBHOOK_SECRET}\n`);

    await expect(
      setHubEnvironment(options({ privateKeyFile: join(dir, "absent.pem") }), run.deps),
    ).rejects.toThrow(/absent\.pem/);
    const refusal = setHubEnvironment(options({ privateKeyFile: notPem }), run.deps);
    await expect(refusal).rejects.toThrow(/not\.pem.*PEM/);
    await refusal.catch((error: Error) => expect(error.message).not.toContain(WEBHOOK_SECRET));
    await expect(
      setHubEnvironment(options({ webhookSecretFile: secretFile("blank", "\n") }), run.deps),
    ).rejects.toThrow(/blank is empty/);
    expect(run.children()).toEqual([]);
  });
});
