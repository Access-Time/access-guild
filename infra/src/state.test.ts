import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
  configureModelEndpoint,
  type HostUser,
  loadComposeSettings,
  readComposeSettings,
  runningReviewerUserProblem,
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
/** A key file as the model endpoint's operator hands it over, outside the state directory. */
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
    // Filled later by `model-endpoint` and `bridge-access`.
    expect(read(join(stateDir, "reviewer/model-key"))).toBe("");
    expect(read(join(stateDir, "reviewer/bridge-key"))).toBe("");
    // Provider logins and endpoint config belong to the model endpoint, outside this project.
    expect(readdirSync(stateDir)).toEqual(["reviewer"]);

    for (const dir of [stateDir, join(stateDir, "reviewer")]) {
      expect(mode(dir)).toBe(0o700);
    }
    for (const file of ["reviewer/eve-key", "reviewer/model-key", "reviewer/bridge-key"]) {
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
      DIAGNOSTIC_RETENTION_DAYS: "30",
      REVIEWER_UID: "1000",
      REVIEWER_GID: "1000",
    });
    expect(read(envFile)).not.toContain(read(join(stateDir, "reviewer/eve-key")).trim());
  });

  it("keeps existing credentials and prior settings when run again", () => {
    bootstrapState({ stateDir, envFile, reviewerPort: "3555" });
    configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    const before = ["reviewer/eve-key", "reviewer/model-key"].map((f) => read(join(stateDir, f)));

    const result = bootstrapState({ stateDir, envFile });

    expect(["reviewer/eve-key", "reviewer/model-key"].map((f) => read(join(stateDir, f)))).toEqual(
      before,
    );
    expect(readComposeSettings(envFile)).toMatchObject({
      REVIEWER_PORT: "3555",
      MODEL_ENDPOINT_URL: ENDPOINT,
    });
    expect(result.created).toBe(false);
  });

  it("drops the model endpoint login volume and network settings an older bootstrap wrote", () => {
    writeFileSync(
      envFile,
      `FACTORY_STATE_DIR=${stateDir}\nPROXY_AUTH_VOLUME=old-auth\nMODEL_NETWORK=old-network\n`,
    );

    bootstrapState({ stateDir, envFile, host: mac });

    expect(readComposeSettings(envFile)).not.toHaveProperty("PROXY_AUTH_VOLUME");
    expect(readComposeSettings(envFile)).not.toHaveProperty("MODEL_NETWORK");
  });

  it("records a configured local diagnostic retention and keeps it on later runs", () => {
    bootstrapState({ stateDir, envFile, retentionDays: "14" });
    bootstrapState({ stateDir, envFile });

    expect(readComposeSettings(envFile).DIAGNOSTIC_RETENTION_DAYS).toBe("14");
  });

  it("rejects a retention that is not a positive whole number of days", () => {
    for (const retentionDays of ["0", "01", "-1", "2.5", "month"]) {
      expect(() => bootstrapState({ stateDir, envFile, retentionDays })).toThrow(
        /retention .*whole number of days/i,
      );
    }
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
        DIAGNOSTIC_RETENTION_DAYS: "1",
        REVIEWER_MODEL: "gpt-6.2-sol",
      });
    expect(load).toThrow(/REVIEWER_UID=0 \(\.env: 1000\)/);
    expect(load).toThrow(/DIAGNOSTIC_RETENTION_DAYS=1 \(\.env: 30\)/);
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

  it("refuses a hand-edited retention that is not a positive whole number of days", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    appendFileSync(envFile, "DIAGNOSTIC_RETENTION_DAYS=0\n");

    expect(() => loadComposeSettings(envFile, {})).toThrow(/retention .*whole number of days/i);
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
  const PRODUCER = `${PRINCIPAL}+github-bridge`;
  const tokenFile = () => join(stateDir, "reviewer/board-token");

  it("bootstraps no Board credential, leaving the Board worker off", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(existsSync(tokenFile())).toBe(false);
    expect(readComposeSettings(envFile).BOARD_REVIEW_CHANNEL).toBeUndefined();
  });

  it("writes the review channel and the bridge producer actor for a bridge principal", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(configureBoard({ envFile, channel: "review", producer: PRINCIPAL })).toEqual({
      trustedProducer: PRODUCER,
      removedBoardToken: false,
    });
    expect(readComposeSettings(envFile)).toMatchObject({
      BOARD_REVIEW_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: PRODUCER,
    });
    // Naming the bridge producer actor itself is the same setting.
    configureBoard({ envFile, channel: "review", producer: PRODUCER });
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(PRODUCER);
  });

  it("removes an old reviewer Board token and the Board team and name it no longer needs", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    writeFileSync(tokenFile(), "old-vercel-token\n", { mode: 0o400 });
    appendFileSync(envFile, "BOARD_TEAM=access-time\nBOARD_NAME=factory\n");

    expect(configureBoard({ envFile, channel: "review", producer: PRINCIPAL })).toMatchObject({
      removedBoardToken: true,
    });

    expect(existsSync(tokenFile())).toBe(false);
    const settings = readComposeSettings(envFile);
    expect(settings).not.toHaveProperty("BOARD_TEAM");
    expect(settings).not.toHaveProperty("BOARD_NAME");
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

    for (const producer of [
      "github-bridge",
      `${PRINCIPAL}+reviewer`,
      `${PRINCIPAL}+acceptance-bridge`,
    ]) {
      expect(() => configureBoard({ envFile, channel: "review", producer }), producer).toThrow(
        /principal/,
      );
    }
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBeUndefined();
  });
});

describe("starting the reviewer", () => {
  const keyFile = () => join(stateDir, "reviewer/bridge-key");
  const bootstrapped = () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    return () => loadComposeSettings(envFile, {});
  };

  it("refuses to start without the model endpoint and its key, naming the fix", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });

    const start = () => checkReviewerStartable(loadComposeSettings(envFile, {}));
    expect(start).toThrow(/MODEL_ENDPOINT_URL.*model endpoint key.*model-endpoint --url/s);
  });

  it("refuses to start without the bridge URL and the reviewer access key, naming the fix", () => {
    const settings = bootstrapped();

    expect(() => checkReviewerStartable(settings())).toThrow(
      /GITHUB_BRIDGE_URL.*reviewer access key.*bridge-access/s,
    );
  });

  it("refuses to start with a bridge URL but an empty reviewer access key", () => {
    const settings = bootstrapped();
    appendFileSync(
      envFile,
      "GITHUB_BRIDGE_URL=https://bridge.example.test/api/github/repository-access\n",
    );

    expect(() => checkReviewerStartable(settings())).toThrow(/reviewer access key/);
    expect(() => checkReviewerStartable(settings())).not.toThrow(/GITHUB_BRIDGE_URL/);
  });

  it("refuses to start while an old reviewer Board token is still in the state directory", () => {
    const settings = bootstrapped();
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });
    writeFileSync(join(stateDir, "reviewer/board-token"), "old-vercel-token\n", { mode: 0o400 });

    const start = () => checkReviewerStartable(settings());
    expect(start).toThrow(/Board token.*board-setup/s);
    expect(start).not.toThrow(/old-vercel-token/);
  });

  it("starts once bridge access is set up, without printing the key", () => {
    const settings = bootstrapped();
    configureBridgeAccess({ envFile, url: "https://bridge.example.test" });

    expect(read(keyFile()).trim()).not.toBe("");
    expect(() => checkReviewerStartable(settings())).not.toThrow();
  });
});

describe("repository access through the GitHub bridge", () => {
  const keyFile = () => join(stateDir, "reviewer/bridge-key");
  const URL = "https://bridge.example.test/api/github/repository-access";

  it("bootstraps an empty reviewer access key until bridge access is set up", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(read(keyFile())).toBe("");
    expect(mode(keyFile())).toBe(0o400);
    expect(readComposeSettings(envFile).GITHUB_BRIDGE_URL).toBeUndefined();
  });

  it("generates a private reviewer access key once and records the bridge URL as a setting", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    expect(configureBridgeAccess({ envFile, url: "https://bridge.example.test" })).toEqual({
      url: URL,
      gatewayUrl: "https://bridge.example.test/api/board-gateway",
      generated: true,
    });
    const key = read(keyFile()).trim();
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(mode(keyFile())).toBe(0o400);
    expect(readComposeSettings(envFile).GITHUB_BRIDGE_URL).toBe(URL);
    expect(read(envFile)).not.toContain(key);

    // Setting the URL again keeps the key the bridge already holds; rotating replaces it.
    expect(configureBridgeAccess({ envFile, url: URL }).generated).toBe(false);
    expect(read(keyFile()).trim()).toBe(key);
    expect(configureBridgeAccess({ envFile, url: URL, rotate: true }).generated).toBe(true);
    expect(read(keyFile()).trim()).not.toBe(key);

    bootstrapState({ stateDir, envFile, host: mac });
    expect(loadComposeSettings(envFile, {}).GITHUB_BRIDGE_URL).toBe(URL);
  });

  it("names the actor the reviewer writes as once the bridge producer is known", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureBoard({
      envFile,
      channel: "review",
      producer: "vercel:project:prj_bridge:production",
    });

    expect(configureBridgeAccess({ envFile, url: URL })).toMatchObject({
      gatewayUrl: "https://bridge.example.test/api/board-gateway",
      reviewerActor: "vercel:project:prj_bridge:production+reviewer",
    });
  });

  it("refuses a bridge URL that is not HTTPS", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    expect(() => configureBridgeAccess({ envFile, url: "http://bridge.example.test" })).toThrow(
      /https/,
    );
    expect(read(keyFile())).toBe("");
  });
});

describe("model endpoint outside this project", () => {
  it("records the endpoint URL and copies the issued key as a 0400 secret", () => {
    bootstrapState({ stateDir, envFile, host: mac });

    const result = configureModelEndpoint({
      envFile,
      url: `${ENDPOINT}/`,
      keyFile: issuedKey("issued-key-1"),
    });

    expect(result).toEqual({ url: ENDPOINT });
    expect(read(join(stateDir, "reviewer/model-key"))).toBe("issued-key-1\n");
    expect(mode(join(stateDir, "reviewer/model-key"))).toBe(0o400);
    expect(readComposeSettings(envFile).MODEL_ENDPOINT_URL).toBe(ENDPOINT);
    expect(read(envFile)).not.toContain("issued-key-1");
    expect(JSON.stringify(result)).not.toContain("issued-key-1");
  });

  it("replaces the key and URL on a later run and drops a network an older setup recorded", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") });
    appendFileSync(envFile, "MODEL_NETWORK=old-network\n");

    const local = "http://host.docker.internal:4000/v1";
    configureModelEndpoint({ envFile, url: local, keyFile: issuedKey("issued-key-2") });

    expect(read(join(stateDir, "reviewer/model-key"))).toBe("issued-key-2\n");
    expect(readComposeSettings(envFile).MODEL_ENDPOINT_URL).toBe(local);
    expect(readComposeSettings(envFile)).not.toHaveProperty("MODEL_NETWORK");
  });

  it("accepts https anywhere, and plain http only for an endpoint on the same machine", () => {
    bootstrapState({ stateDir, envFile, host: mac });
    const keyFile = issuedKey("issued-key-1");
    for (const url of [
      "https://models.example.test/v1",
      "https://models/v1",
      "http://host.docker.internal:4000/v1",
      "http://HOST.DOCKER.INTERNAL:4000/v1",
    ]) {
      expect(() => configureModelEndpoint({ envFile, url, keyFile }), url).not.toThrow();
    }
    for (const url of [
      "http://models.example.test/v1",
      "http://10.0.0.5:4000/v1",
      "http://localhost:4000/v1",
      "http://models:4000/v1",
      "http://host.docker.internal.example:4000/v1",
    ]) {
      expect(() => configureModelEndpoint({ envFile, url, keyFile }), url).toThrow(/clear text/);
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
      expect(() => configureModelEndpoint({ envFile, url, keyFile }), url).toThrow();
    }
    expect(() =>
      configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: join(root, "missing") }),
    ).toThrow(/Cannot read the key file/);
    const twoKeys = join(root, "two-keys");
    writeFileSync(twoKeys, "key-1 key-2\n");
    expect(() => configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: twoKeys })).toThrow(
      /exactly one key/,
    );
  });

  it("needs a bootstrapped state directory", () => {
    expect(() =>
      configureModelEndpoint({ envFile, url: ENDPOINT, keyFile: issuedKey("issued-key-1") }),
    ).toThrow(/bootstrap/);
  });
});
