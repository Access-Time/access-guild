import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { storeMachineKey } from "./machine-key.ts";
import {
  bootstrapState,
  type ComposeSettings,
  checkSecretAccess,
  configureHub,
  configureModelApi,
  type HostUser,
  loadComposeSettings,
  readComposeSettings,
  startableAgents,
} from "./state.ts";

let root: string;
let stateDir: string;
let envFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "factory-state-"));
  stateDir = join(root, ".state");
  envFile = join(root, ".env");
});

const mode = (path: string) => statSync(path).mode & 0o777;
const mac: HostUser = { platform: "darwin", uid: 501, gid: 20 };
const linux: HostUser = { platform: "linux", uid: 4242, gid: 4343 };
const secretOwner = () => statSync(join(stateDir, "reviewer/eve-key")).uid;
const read = (path: string) => readFileSync(path, "utf8");
const ENDPOINT = "https://models.example.test/v1";
const issuedKey = (value: string) => {
  const path = join(root, `issued-${value}`);
  writeFileSync(path, `${value}\n`, { mode: 0o400 });
  return path;
};

describe("credential bootstrap", () => {
  it("provisions machine keys and each agent's operator key with private permissions and no provider credential", () => {
    const result = bootstrapState({ stateDir, envFile, host: mac });

    for (const agent of ["reviewer", "explainer"]) {
      expect(read(join(stateDir, `${agent}/eve-key`)).trim().length).toBeGreaterThanOrEqual(32);
    }
    expect(read(join(stateDir, "reviewer/eve-key"))).not.toBe(
      read(join(stateDir, "explainer/eve-key")),
    );
    expect(read(join(stateDir, "model-key"))).toBe("");
    expect(read(join(stateDir, "reviewer/machine-key"))).toBe("");
    expect(read(join(stateDir, "explainer/machine-key"))).toBe("");
    expect(readdirSync(stateDir).sort()).toEqual(["explainer", "model-key", "reviewer"]);

    for (const dir of [stateDir, join(stateDir, "reviewer"), join(stateDir, "explainer")]) {
      expect(mode(dir)).toBe(0o700);
    }
    for (const file of [
      "reviewer/eve-key",
      "explainer/eve-key",
      "reviewer/machine-key",
      "explainer/machine-key",
      "model-key",
    ]) {
      expect(mode(join(stateDir, file))).toBe(0o400);
    }
    expect(result.created).toBe(true);
  });

  it("records non-secret Compose settings only", () => {
    bootstrapState({ stateDir, envFile, models: { reviewer: "gpt-6.1-sol" }, host: mac });

    expect(readComposeSettings(envFile)).toEqual({
      FACTORY_STATE_DIR: stateDir,
      REVIEWER_MODEL: "gpt-6.1-sol",
      EXPLAINER_MODEL: "gpt-6.2-sol",
      FACTORY_UID: "1000",
      FACTORY_GID: "1000",
    });
    expect(read(envFile)).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });

  it("keeps existing credentials and prior settings when run again", () => {
    bootstrapState({ stateDir, envFile, models: { reviewer: "gpt-6.1-sol" } });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    const before = ["reviewer/eve-key", "model-key"].map((f) => read(join(stateDir, f)));

    const result = bootstrapState({ stateDir, envFile });

    expect(["reviewer/eve-key", "model-key"].map((f) => read(join(stateDir, f)))).toEqual(before);
    expect(readComposeSettings(envFile)).toMatchObject({
      REVIEWER_MODEL: "gpt-6.1-sol",
      MODEL_API_URL: ENDPOINT,
    });
    expect(result.created).toBe(false);
  });

  it("keeps a review deadline the operator set by hand", () => {
    bootstrapState({ stateDir, envFile });
    writeFileSync(envFile, `${readFileSync(envFile, "utf8")}REVIEW_DEADLINE_MINUTES=45\n`);

    bootstrapState({ stateDir, envFile });

    expect(readComposeSettings(envFile).REVIEW_DEADLINE_MINUTES).toBe("45");
  });

  it("keeps an agent's context window the operator set by hand", () => {
    bootstrapState({ stateDir, envFile });
    writeFileSync(
      envFile,
      `${readFileSync(envFile, "utf8")}REVIEWER_CONTEXT_WINDOW_TOKENS=400000\n`,
    );

    bootstrapState({ stateDir, envFile });

    const settings = readComposeSettings(envFile);
    expect(settings.REVIEWER_CONTEXT_WINDOW_TOKENS).toBe("400000");
    expect(settings.EXPLAINER_CONTEXT_WINDOW_TOKENS).toBeUndefined();
  });

  it("runs agents as the Linux operator's uid/gid so it can read the 0400 secrets", () => {
    bootstrapState({ stateDir, envFile, host: linux });

    expect(readComposeSettings(envFile)).toMatchObject({
      FACTORY_UID: "4242",
      FACTORY_GID: "4343",
    });
    const settings = {
      ...(readComposeSettings(envFile) as ComposeSettings),
      FACTORY_UID: String(secretOwner()),
    };
    expect(() => checkSecretAccess(settings, linux)).not.toThrow();
  });

  it("refuses to bootstrap as root uid or gid on Linux instead of running agents as root", () => {
    for (const host of [
      { ...linux, uid: 0, gid: 0 },
      { ...linux, gid: 0 },
    ]) {
      expect(() => bootstrapState({ stateDir, envFile, host })).toThrow(/non-root/i);
    }
  });

  it("reports Linux agent secrets the container user cannot read, with a fix", () => {
    bootstrapState({ stateDir, envFile, host: linux });
    const owner = secretOwner();
    const settings = {
      ...(readComposeSettings(envFile) as ComposeSettings),
      FACTORY_UID: String(owner + 1),
    };

    expect(() => checkSecretAccess(settings, linux)).toThrow(
      new RegExp(`owned by uid ${owner}.*run as uid ${owner + 1}.*bootstrap`, "s"),
    );
    expect(() => checkSecretAccess(settings, mac)).not.toThrow();
  });

  it("refuses to run on a state directory others can read", () => {
    mkdirSync(stateDir, { mode: 0o755 });

    expect(() => bootstrapState({ stateDir, envFile })).toThrow(/permissions/i);
  });

  it("moves the model API key out of the reviewer's folder, keeping its contents", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    chmodSync(join(stateDir, "model-key"), 0o600);
    renameSync(join(stateDir, "model-key"), join(stateDir, "reviewer", "model-key"));
    writeFileSync(join(stateDir, "model-key"), "", { mode: 0o400 });
    writeFileSync(envFile, `FACTORY_STATE_DIR=${stateDir}\nREVIEWER_UID=1000\nREVIEWER_GID=1000\n`);

    bootstrapState({ stateDir, envFile, host: mac });

    expect(read(join(stateDir, "model-key"))).toBe("issued-key-1\n");
    expect(readdirSync(join(stateDir, "reviewer")).sort()).toEqual([
      "control",
      "eve-key",
      "machine-key",
    ]);
    expect(readComposeSettings(envFile)).not.toHaveProperty("REVIEWER_UID");
    expect(readComposeSettings(envFile)).toMatchObject({ FACTORY_UID: "1000" });
  });

  it("never reports secret values in its result", () => {
    const result = bootstrapState({ stateDir, envFile });
    const text = JSON.stringify(result);

    expect(text).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });
});

describe("loading Compose settings", () => {
  it("refuses shell-exported values that would override a setting Compose reads from .env, and accepts ones that agree", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    const load = () =>
      loadComposeSettings(envFile, {
        FACTORY_UID: "0",
        EXPLAINER_MODEL: "gpt-6.1-sol",
        REVIEWER_MODEL: "gpt-6.2-sol",
      });
    expect(load).toThrow(/FACTORY_UID=0 \(\.env: 1000\)/);
    expect(load).toThrow(/EXPLAINER_MODEL=gpt-6\.1-sol \(\.env: gpt-6\.2-sol\)/);
    expect(load).toThrow(/unset/);
    expect(load).not.toThrow(/REVIEWER_MODEL/);
    expect(loadComposeSettings(envFile, { REVIEWER_MODEL: "gpt-6.2-sol" }).FACTORY_UID).toBe(
      "1000",
    );
  });

  it("refuses an agent uid or gid of 0, or one that is not a number, from a hand-edited .env", () => {
    for (const edit of ["FACTORY_UID=0", "FACTORY_GID=0", "FACTORY_UID=node", "FACTORY_GID="]) {
      bootstrapState({ stateDir, envFile, host: mac });
      appendFileSync(envFile, `${edit}\n`);

      expect(() => loadComposeSettings(envFile, {}), edit).toThrow(/never run as root/);
    }
  });

  it("asks for bootstrap when .env still holds the reviewer-only uid and gid settings", () => {
    writeFileSync(envFile, `FACTORY_STATE_DIR=${stateDir}\nREVIEWER_UID=1000\nREVIEWER_GID=1000\n`);

    expect(() => loadComposeSettings(envFile, {})).toThrow(/pnpm factory bootstrap/);
  });
});

describe("the hub URL", () => {
  const HUB_URL = "https://happy-otter-123.convex.cloud";

  it("records the hub's origin as a setting that bootstrap keeps", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    expect(readComposeSettings(envFile).HUB_URL).toBeUndefined();

    expect(configureHub({ envFile, url: `${HUB_URL}/` })).toEqual({ url: HUB_URL });
    expect(readComposeSettings(envFile).HUB_URL).toBe(HUB_URL);

    bootstrapState({ stateDir, envFile, host: mac });
    expect(loadComposeSettings(envFile, {}).HUB_URL).toBe(HUB_URL);
  });

  it("accepts https, and plain http only for a hub on this machine", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    for (const url of [HUB_URL, "http://127.0.0.1:3210", "http://host.docker.internal:3210"]) {
      expect(() => configureHub({ envFile, url }), url).not.toThrow();
    }
    for (const url of ["http://hub.example.test", "ftp://hub.example.test", "not a url"]) {
      expect(() => configureHub({ envFile, url }), url).toThrow(/HUB_URL|hub URL/);
    }
  });

  it("refuses a hub URL with a path, a query or credentials", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    for (const url of [
      `${HUB_URL}/api/query`,
      `${HUB_URL}/?key=1`,
      "https://user:pass@happy-otter-123.convex.cloud",
    ]) {
      expect(() => configureHub({ envFile, url }), url).toThrow(/plain/);
    }
    expect(readComposeSettings(envFile).HUB_URL).toBeUndefined();
  });

  it("drops the bridge, Vercel Board and agent port settings at bootstrap", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    appendFileSync(
      envFile,
      "BRIDGE_URL=https://bridge.example.test/api/github/repository-access\nBOARD_CHANNEL=review\nBOARD_TRUSTED_PRODUCER=vercel:project:prj_x:production+bridge\nREVIEWER_PORT=3002\n",
    );

    bootstrapState({ stateDir, envFile, host: mac });

    const settings = readComposeSettings(envFile);
    expect(settings).not.toHaveProperty("BRIDGE_URL");
    expect(settings).not.toHaveProperty("BOARD_CHANNEL");
    expect(settings).not.toHaveProperty("BOARD_TRUSTED_PRODUCER");
    expect(settings).not.toHaveProperty("REVIEWER_PORT");
  });
});

describe("starting the agents", () => {
  const KEY = `agm_${"A".repeat(43)}`;
  const bootstrapped = () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    return () => loadComposeSettings(envFile, {});
  };
  const roles = (settings: ComposeSettings) => startableAgents(settings).map((a) => a.role);

  it("refuses to start without the model API and its key, naming the fix", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureHub({ envFile, url: "https://happy-otter-123.convex.cloud" });

    const start = () => startableAgents(loadComposeSettings(envFile, {}));
    expect(start).toThrow(/MODEL_API_URL.*model API key.*model-api --url/s);
  });

  it("refuses to start without HUB_URL, naming the fix", async () => {
    const settings = bootstrapped();
    await storeMachineKey({ stateDir, role: "reviewer", key: KEY });

    expect(() => startableAgents(settings())).toThrow(
      /HUB_URL is not set.*pnpm factory setup --hub-url/s,
    );
  });

  it("refuses to start when no agent has a machine key, naming the fix", () => {
    const settings = bootstrapped();
    configureHub({ envFile, url: "https://happy-otter-123.convex.cloud" });

    expect(() => startableAgents(settings())).toThrow(
      /no agent has a machine key.*pnpm factory machine-key <role>/s,
    );
  });

  it("starts only the agents that have a machine key", async () => {
    const settings = bootstrapped();
    configureHub({ envFile, url: "https://happy-otter-123.convex.cloud" });
    await storeMachineKey({ stateDir, role: "explainer", key: KEY });

    expect(roles(settings())).toEqual(["explainer"]);

    await storeMachineKey({ stateDir, role: "reviewer", key: KEY });
    expect(roles(settings())).toEqual(["reviewer", "explainer"]);
  });
});

describe("model API outside this project", () => {
  it("records the model API URL and copies the issued key as a 0400 secret", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    const result = configureModelApi({
      envFile,
      url: `${ENDPOINT}/`,
      keyFile: issuedKey("issued-key-1"),
    });

    expect(result).toEqual({ url: ENDPOINT });
    expect(read(join(stateDir, "model-key"))).toBe("issued-key-1\n");
    expect(mode(join(stateDir, "model-key"))).toBe(0o400);
    expect(readComposeSettings(envFile).MODEL_API_URL).toBe(ENDPOINT);
    expect(read(envFile)).not.toContain("issued-key-1");
    expect(JSON.stringify(result)).not.toContain("issued-key-1");
  });

  it("replaces the key and URL on a later run", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });

    const local = "http://host.docker.internal:4000/v1";
    configureModelApi({ envFile, url: local, keyFile: issuedKey("issued-key-2") });

    expect(read(join(stateDir, "model-key"))).toBe("issued-key-2\n");
    expect(readComposeSettings(envFile).MODEL_API_URL).toBe(local);
  });

  it("accepts https anywhere, and plain http only for a model API on the same machine", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    const keyFile = issuedKey("issued-key-1");
    for (const url of [
      "https://models.example.test/v1",
      "https://models/v1",
      "http://host.docker.internal:4000/v1",
      "http://HOST.DOCKER.INTERNAL:4000/v1",
    ]) {
      expect(() => configureModelApi({ envFile, url, keyFile }), url).not.toThrow();
    }
    for (const url of [
      "http://models.example.test/v1",
      "http://10.0.0.5:4000/v1",
      "http://localhost:4000/v1",
      "http://models:4000/v1",
      "http://host.docker.internal.example:4000/v1",
    ]) {
      expect(() => configureModelApi({ envFile, url, keyFile }), url).toThrow(/clear text/);
    }
  });

  it("refuses URLs with credentials, queries or other schemes, and unusable key files", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    const keyFile = issuedKey("issued-key-1");
    for (const url of [
      "https://user:pass@models.example.test/v1",
      "https://models.example.test/v1?key=1",
      "ftp://models.example.test/v1",
      "not a url",
    ]) {
      expect(() => configureModelApi({ envFile, url, keyFile }), url).toThrow();
    }
    expect(() =>
      configureModelApi({ envFile, url: ENDPOINT, keyFile: join(root, "missing") }),
    ).toThrow(/Cannot read the key file/);
    const twoKeys = join(root, "two-keys");
    writeFileSync(twoKeys, "key-1 key-2\n");
    expect(() => configureModelApi({ envFile, url: ENDPOINT, keyFile: twoKeys })).toThrow(
      /exactly one key/,
    );
  });

  it("needs a bootstrapped state directory", () => {
    expect(() =>
      configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") }),
    ).toThrow(/bootstrap/);
  });
});
