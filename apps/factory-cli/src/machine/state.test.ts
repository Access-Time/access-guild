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
import {
  bootstrapState,
  bridgeOrigin,
  type ComposeSettings,
  checkAgentsStartable,
  checkSecretAccess,
  configureBoard,
  configureBridgeAccess,
  configureModelApi,
  type HostUser,
  loadComposeSettings,
  readComposeSettings,
  storeAgentKey,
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
    expect(read(join(stateDir, "agent-key"))).toBe("");
    expect(readdirSync(stateDir).sort()).toEqual([
      "agent-key",
      "explainer",
      "model-key",
      "reviewer",
    ]);

    for (const dir of [stateDir, join(stateDir, "reviewer"), join(stateDir, "explainer")]) {
      expect(mode(dir)).toBe(0o700);
    }
    for (const file of ["reviewer/eve-key", "explainer/eve-key", "model-key", "agent-key"]) {
      expect(mode(join(stateDir, file))).toBe(0o400);
    }
    expect(result.created).toBe(true);
  });

  it("records non-secret Compose settings only", () => {
    bootstrapState({ stateDir, envFile, models: { reviewer: "gpt-6.1-sol" }, host: mac });

    expect(readComposeSettings(envFile)).toEqual({
      FACTORY_STATE_DIR: stateDir,
      REVIEWER_MODEL: "gpt-6.1-sol",
      REVIEWER_PORT: "3002",
      EXPLAINER_MODEL: "gpt-6.2-sol",
      EXPLAINER_PORT: "3003",
      FACTORY_UID: "1000",
      FACTORY_GID: "1000",
    });
    expect(read(envFile)).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });

  it("keeps existing credentials and prior settings when run again", () => {
    bootstrapState({ stateDir, envFile, ports: { reviewer: "3555" } });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    const before = ["reviewer/eve-key", "model-key"].map((f) => read(join(stateDir, f)));

    const result = bootstrapState({ stateDir, envFile });

    expect(["reviewer/eve-key", "model-key"].map((f) => read(join(stateDir, f)))).toEqual(before);
    expect(readComposeSettings(envFile)).toMatchObject({
      REVIEWER_PORT: "3555",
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

  it("moves the machine keys out of the reviewer's folder, keeping their contents", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    storeAgentKey(stateDir, "agent-pem");
    for (const file of ["model-key", "agent-key"]) {
      const contents = read(join(stateDir, file));
      chmodSync(join(stateDir, file), 0o600);
      renameSync(join(stateDir, file), join(stateDir, "reviewer", file));
      writeFileSync(join(stateDir, file), "", { mode: 0o400 });
      expect(read(join(stateDir, "reviewer", file))).toBe(contents);
    }
    writeFileSync(envFile, `FACTORY_STATE_DIR=${stateDir}\nREVIEWER_UID=1000\nREVIEWER_GID=1000\n`);

    bootstrapState({ stateDir, envFile, host: mac });

    expect(read(join(stateDir, "model-key"))).toBe("issued-key-1\n");
    expect(read(join(stateDir, "agent-key"))).toBe("agent-pem\n");
    expect(readdirSync(join(stateDir, "reviewer")).sort()).toEqual(["control", "eve-key"]);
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
        REVIEWER_PORT: "4000",
        REVIEWER_MODEL: "gpt-6.2-sol",
      });
    expect(load).toThrow(/FACTORY_UID=0 \(\.env: 1000\)/);
    expect(load).toThrow(/REVIEWER_PORT=4000 \(\.env: 3002\)/);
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

describe("reviewer Board setup", () => {
  const PRINCIPAL = "vercel:project:prj_bridge:production";
  const PRODUCER = `${PRINCIPAL}+bridge`;

  it("bootstraps no Board credential, leaving the Board worker off", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(readComposeSettings(envFile).BOARD_CHANNEL).toBeUndefined();
  });

  it("writes the review channel and the bridge producer actor for a bridge principal or that actor", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(configureBoard({ envFile, channel: "review", producer: PRINCIPAL })).toEqual({
      trustedProducer: PRODUCER,
    });
    expect(readComposeSettings(envFile)).toMatchObject({
      BOARD_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: PRODUCER,
    });
    configureBoard({ envFile, channel: "review", producer: PRODUCER });
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(PRODUCER);
  });

  it("keeps the Board settings across bootstrap", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBoard({ envFile, channel: "review", producer: PRINCIPAL });

    bootstrapState({ stateDir, envFile, host: mac });

    expect(loadComposeSettings(envFile, {})).toMatchObject({
      BOARD_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: PRODUCER,
    });
  });

  it("refuses a producer given as a handle or as any actor but the bridge producer", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    for (const producer of ["bridge", `${PRINCIPAL}+reviewer`, `${PRINCIPAL}+acceptance-bridge`]) {
      expect(() => configureBoard({ envFile, channel: "review", producer }), producer).toThrow(
        /principal/,
      );
    }
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBeUndefined();
  });
});

describe("starting the agents", () => {
  const bootstrapped = () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    return () => loadComposeSettings(envFile, {});
  };

  it("refuses to start without the model API and its key, naming the fix", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });

    const start = () => checkAgentsStartable(loadComposeSettings(envFile, {}));
    expect(start).toThrow(/MODEL_API_URL.*model API key.*model-api --url/s);
  });

  it("refuses to start without the bridge URL and a paired agent key, naming the fix", () => {
    const settings = bootstrapped();

    expect(() => checkAgentsStartable(settings())).toThrow(
      /BRIDGE_URL.*not paired.*pnpm factory setup/s,
    );
  });

  it("starts with the bridge URL and a paired agent key", () => {
    const settings = bootstrapped();
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });
    storeAgentKey(stateDir, "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----");

    expect(() => checkAgentsStartable(settings())).not.toThrow();
    expect(mode(join(stateDir, "agent-key"))).toBe(0o400);
  });

  it("refuses to start with a bridge URL but no agent key", () => {
    const settings = bootstrapped();
    appendFileSync(
      envFile,
      "BRIDGE_URL=https://bridge.example.test/api/github/repository-access\n",
    );

    expect(() => checkAgentsStartable(settings())).toThrow(/not paired/);
    expect(() => checkAgentsStartable(settings())).not.toThrow(/BRIDGE_URL/);
  });
});

describe("the bridge URL", () => {
  const URL = "https://bridge.example.test/api/github/repository-access";

  it("records the bridge's repository-access URL as a setting that bootstrap keeps", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    expect(readComposeSettings(envFile).BRIDGE_URL).toBeUndefined();

    expect(configureBridgeAccess({ envFile, url: "https://bridge.example.test" })).toEqual({
      url: URL,
    });
    expect(readComposeSettings(envFile).BRIDGE_URL).toBe(URL);

    bootstrapState({ stateDir, envFile, host: mac });
    expect(loadComposeSettings(envFile, {}).BRIDGE_URL).toBe(URL);
  });

  it("refuses a bridge URL that is not HTTPS", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    expect(() => configureBridgeAccess({ envFile, url: "http://bridge.example.test" })).toThrow(
      /https/,
    );
    expect(readComposeSettings(envFile).BRIDGE_URL).toBeUndefined();
  });

  it("gives the admin commands only an HTTPS bridge origin, from --url or the setting", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    expect(() => bridgeOrigin(envFile, "http://bridge.example.test")).toThrow(/https/);

    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });
    expect(bridgeOrigin(envFile, undefined)).toBe("https://bridge.example.test");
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
