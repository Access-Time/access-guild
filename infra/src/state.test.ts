import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapState,
  type ComposeSettings,
  checkReviewerSecretAccess,
  checkReviewerStartable,
  configureBoard,
  configureBridgeAccess,
  configureModelApi,
  type HostUser,
  loadComposeSettings,
  readComposeSettings,
  runningReviewerUserProblem,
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
// Fixed non-root ids, so the tests behave the same when the suite itself runs as root.
const mac: HostUser = { platform: "darwin", uid: 501, gid: 20 };
const linux: HostUser = { platform: "linux", uid: 4242, gid: 4343 };
/** The uid that actually owns the bootstrapped secret files in this test process. */
const secretOwner = () => statSync(join(stateDir, "reviewer/eve-key")).uid;
const read = (path: string) => readFileSync(path, "utf8");
const ENDPOINT = "https://models.example.test/v1";
/** A key file as the model API's operator hands it over, outside the state directory. */
const issuedKey = (value: string) => {
  const path = join(root, `issued-${value}`);
  writeFileSync(path, `${value}\n`, { mode: 0o400 });
  return path;
};

describe("credential bootstrap", () => {
  it("provisions reviewer secrets with private permissions and no provider credential", () => {
    const result = bootstrapState({ stateDir, envFile, host: mac });

    const eveKey = read(join(stateDir, "reviewer/eve-key")).trim();
    expect(eveKey.length).toBeGreaterThanOrEqual(32);
    // Filled later by `model-api` and pairing in `setup`.
    expect(read(join(stateDir, "reviewer/model-key"))).toBe("");
    expect(read(join(stateDir, "reviewer/agent-key"))).toBe("");
    // Provider logins and model API config belong to the model API, outside this project.
    expect(readdirSync(stateDir)).toEqual(["reviewer"]);

    for (const dir of [stateDir, join(stateDir, "reviewer")]) {
      expect(mode(dir)).toBe(0o700);
    }
    for (const file of ["reviewer/eve-key", "reviewer/model-key", "reviewer/agent-key"]) {
      expect(mode(join(stateDir, file))).toBe(0o400);
    }
    expect(result.created).toBe(true);
  });

  it("records non-secret Compose settings only", () => {
    bootstrapState({ stateDir, envFile, reviewerModel: "gpt-6.1-sol", host: mac });

    expect(readComposeSettings(envFile)).toEqual({
      FACTORY_STATE_DIR: stateDir,
      REVIEWER_MODEL: "gpt-6.1-sol",
      REVIEWER_PORT: "3002",
      REVIEWER_UID: "1000",
      REVIEWER_GID: "1000",
    });
    expect(read(envFile)).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });

  it("keeps existing credentials and prior settings when run again", () => {
    bootstrapState({ stateDir, envFile, reviewerPort: "3555" });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    const before = ["reviewer/eve-key", "reviewer/model-key"].map((f) => read(join(stateDir, f)));

    const result = bootstrapState({ stateDir, envFile });

    expect(["reviewer/eve-key", "reviewer/model-key"].map((f) => read(join(stateDir, f)))).toEqual(
      before,
    );
    expect(readComposeSettings(envFile)).toMatchObject({
      REVIEWER_PORT: "3555",
      MODEL_API_URL: ENDPOINT,
    });
    expect(result.created).toBe(false);
  });

  it("runs the reviewer as the Linux operator's uid/gid so it can read the 0400 secrets", () => {
    bootstrapState({ stateDir, envFile, host: linux });

    expect(readComposeSettings(envFile)).toMatchObject({
      REVIEWER_UID: "4242",
      REVIEWER_GID: "4343",
    });
    const settings = {
      ...(readComposeSettings(envFile) as ComposeSettings),
      REVIEWER_UID: String(secretOwner()),
    };
    expect(() => checkReviewerSecretAccess(settings, linux)).not.toThrow();
  });

  it("refuses to bootstrap as root uid or gid on Linux instead of running the reviewer as root", () => {
    for (const host of [
      { ...linux, uid: 0, gid: 0 },
      { ...linux, gid: 0 },
    ]) {
      expect(() => bootstrapState({ stateDir, envFile, host })).toThrow(/non-root/i);
    }
  });

  it("reports Linux reviewer secrets the container user cannot read, with a fix", () => {
    bootstrapState({ stateDir, envFile, host: linux });
    const owner = secretOwner();
    const settings = {
      ...(readComposeSettings(envFile) as ComposeSettings),
      REVIEWER_UID: String(owner + 1),
    };

    expect(() => checkReviewerSecretAccess(settings, linux)).toThrow(
      new RegExp(`owned by uid ${owner}.*runs as uid ${owner + 1}.*bootstrap`, "s"),
    );
    // Docker Desktop maps file ownership into containers, so macOS needs no uid match.
    expect(() => checkReviewerSecretAccess(settings, mac)).not.toThrow();
  });

  it("refuses to run on a state directory others can read", () => {
    mkdirSync(stateDir, { mode: 0o755 });

    expect(() => bootstrapState({ stateDir, envFile })).toThrow(/permissions/i);
  });

  it("never reports secret values in its result", () => {
    const result = bootstrapState({ stateDir, envFile });
    const text = JSON.stringify(result);

    expect(text).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });
});

describe("loading Compose settings", () => {
  it("refuses shell-exported values that would override any setting Compose reads from .env", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    const load = () =>
      loadComposeSettings(envFile, {
        REVIEWER_UID: "0",
        REVIEWER_PORT: "4000",
        REVIEWER_MODEL: "gpt-6.2-sol",
      });
    expect(load).toThrow(/REVIEWER_UID=0 \(\.env: 1000\)/);
    expect(load).toThrow(/REVIEWER_PORT=4000 \(\.env: 3002\)/);
    expect(load).toThrow(/unset/);
    expect(load).not.toThrow(/REVIEWER_MODEL/);
    // Exported values that agree with .env change nothing and are accepted.
    expect(loadComposeSettings(envFile, { REVIEWER_MODEL: "gpt-6.2-sol" }).REVIEWER_UID).toBe(
      "1000",
    );
  });

  it("refuses a reviewer uid or gid of 0, or one that is not a number, from a hand-edited .env", () => {
    for (const edit of ["REVIEWER_UID=0", "REVIEWER_GID=0", "REVIEWER_UID=node", "REVIEWER_GID="]) {
      bootstrapState({ stateDir, envFile, host: mac });
      appendFileSync(envFile, `${edit}\n`);

      expect(() => loadComposeSettings(envFile, {}), edit).toThrow(/never run as root/);
    }
  });
});

describe("running reviewer user", () => {
  const configured = (uid: string, gid: string) => {
    bootstrapState({ stateDir, envFile, host: mac });
    return { ...loadComposeSettings(envFile, {}), REVIEWER_UID: uid, REVIEWER_GID: gid };
  };

  it("accepts a reviewer running as the configured non-root uid and gid", () => {
    expect(runningReviewerUserProblem(configured("1000", "1000"), { uid: 1000, gid: 1000 })).toBe(
      undefined,
    );
  });

  it("flags a reviewer running as root, whatever the user name or configuration says", () => {
    expect(runningReviewerUserProblem(configured("1000", "1000"), { uid: 0, gid: 1000 })).toMatch(
      /root/,
    );
    expect(runningReviewerUserProblem(configured("1000", "1000"), { uid: 1000, gid: 0 })).toMatch(
      /root/,
    );
  });

  it("flags a reviewer running with ids other than the configured ones", () => {
    expect(
      runningReviewerUserProblem(configured("4242", "4343"), { uid: 1000, gid: 1000 }),
    ).toMatch(/uid 1000.*configured 4242/);
  });
});

describe("reviewer Board setup", () => {
  const PRINCIPAL = "vercel:project:prj_bridge:production";
  const PRODUCER = `${PRINCIPAL}+bridge`;

  it("bootstraps no Board credential, leaving the Board worker off", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(readComposeSettings(envFile).BOARD_REVIEW_CHANNEL).toBeUndefined();
  });

  it("writes the review channel and the bridge producer actor for a bridge principal", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(configureBoard({ envFile, channel: "review", producer: PRINCIPAL })).toEqual({
      trustedProducer: PRODUCER,
    });
    expect(readComposeSettings(envFile)).toMatchObject({
      BOARD_REVIEW_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: PRODUCER,
    });
    // Naming the bridge producer actor itself is the same setting.
    configureBoard({ envFile, channel: "review", producer: PRODUCER });
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(PRODUCER);
  });

  it("keeps the Board settings across bootstrap", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBoard({ envFile, channel: "review", producer: PRINCIPAL });

    bootstrapState({ stateDir, envFile, host: mac });

    expect(loadComposeSettings(envFile, {})).toMatchObject({
      BOARD_REVIEW_CHANNEL: "review",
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

describe("starting the reviewer", () => {
  const bootstrapped = () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    return () => loadComposeSettings(envFile, {});
  };

  it("refuses to start without the model API and its key, naming the fix", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });

    const start = () => checkReviewerStartable(loadComposeSettings(envFile, {}));
    expect(start).toThrow(/MODEL_API_URL.*model API key.*model-api --url/s);
  });

  it("refuses to start without the bridge URL and a paired agent key, naming the fix", () => {
    const settings = bootstrapped();

    expect(() => checkReviewerStartable(settings())).toThrow(
      /BRIDGE_URL.*not paired.*pnpm factory setup/s,
    );
  });

  it("starts with the bridge URL and a paired agent key", () => {
    const settings = bootstrapped();
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });
    storeAgentKey(stateDir, "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----");

    expect(() => checkReviewerStartable(settings())).not.toThrow();
    expect(mode(join(stateDir, "reviewer/agent-key"))).toBe(0o400);
  });

  it("refuses to start with a bridge URL but no agent key", () => {
    const settings = bootstrapped();
    appendFileSync(
      envFile,
      "BRIDGE_URL=https://bridge.example.test/api/github/repository-access\n",
    );

    expect(() => checkReviewerStartable(settings())).toThrow(/not paired/);
    expect(() => checkReviewerStartable(settings())).not.toThrow(/BRIDGE_URL/);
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
    expect(read(join(stateDir, "reviewer/model-key"))).toBe("issued-key-1\n");
    expect(mode(join(stateDir, "reviewer/model-key"))).toBe(0o400);
    expect(readComposeSettings(envFile).MODEL_API_URL).toBe(ENDPOINT);
    expect(read(envFile)).not.toContain("issued-key-1");
    expect(JSON.stringify(result)).not.toContain("issued-key-1");
  });

  it("replaces the key and URL on a later run", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelApi({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });

    const local = "http://host.docker.internal:4000/v1";
    configureModelApi({ envFile, url: local, keyFile: issuedKey("issued-key-2") });

    expect(read(join(stateDir, "reviewer/model-key"))).toBe("issued-key-2\n");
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
