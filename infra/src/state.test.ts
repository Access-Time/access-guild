import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { bootstrapState, readComposeSettings } from "./state.ts";

let root: string;
let stateDir: string;
let envFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "factory-state-"));
  stateDir = join(root, ".state");
  envFile = join(root, ".env");
});

const mode = (path: string) => statSync(path).mode & 0o777;
const read = (path: string) => readFileSync(path, "utf8");

describe("credential bootstrap", () => {
  it("provisions proxy config and reviewer secrets with private permissions", () => {
    const result = bootstrapState({ stateDir, envFile, proxyAuthVolume: "existing-auth" });

    const config = JSON.parse(read(join(stateDir, "proxy/config.yaml")));
    const proxyKey = read(join(stateDir, "reviewer/proxy-key")).trim();
    const eveKey = read(join(stateDir, "reviewer/eve-key")).trim();

    expect(config.access["api-keys"]).toEqual([proxyKey]);
    expect(config.oauth["auth-dir"]).toBe("/root/.cli-proxy-api");
    expect(config.management).toMatchObject({
      "allow-remote": false,
      "disable-control-panel": true,
    });
    expect(proxyKey.length).toBeGreaterThanOrEqual(32);
    expect(eveKey.length).toBeGreaterThanOrEqual(32);
    expect(eveKey).not.toBe(proxyKey);

    for (const dir of [stateDir, join(stateDir, "proxy"), join(stateDir, "reviewer")]) {
      expect(mode(dir)).toBe(0o700);
    }
    for (const file of ["proxy/config.yaml", "reviewer/proxy-key", "reviewer/eve-key"]) {
      expect(mode(join(stateDir, file))).toBe(0o400);
    }
    expect(result.created).toBe(true);
  });

  it("records non-secret Compose settings, including the reused proxy auth volume", () => {
    bootstrapState({
      stateDir,
      envFile,
      proxyAuthVolume: "existing-auth",
      reviewerModel: "gpt-6.1-sol",
    });

    expect(readComposeSettings(envFile)).toEqual({
      FACTORY_STATE_DIR: stateDir,
      PROXY_AUTH_VOLUME: "existing-auth",
      REVIEWER_MODEL: "gpt-6.1-sol",
      REVIEWER_PORT: "3002",
      DIAGNOSTIC_RETENTION_DAYS: "30",
    });
    const env = read(envFile);
    for (const secret of ["reviewer/proxy-key", "reviewer/eve-key"]) {
      expect(env).not.toContain(read(join(stateDir, secret)).trim());
    }
  });

  it("keeps existing credentials and prior settings when run again", () => {
    bootstrapState({ stateDir, envFile, proxyAuthVolume: "existing-auth", reviewerPort: "3555" });
    const before = ["proxy/config.yaml", "reviewer/proxy-key", "reviewer/eve-key"].map((f) =>
      read(join(stateDir, f)),
    );

    const result = bootstrapState({ stateDir, envFile });

    expect(
      ["proxy/config.yaml", "reviewer/proxy-key", "reviewer/eve-key"].map((f) =>
        read(join(stateDir, f)),
      ),
    ).toEqual(before);
    expect(readComposeSettings(envFile)).toMatchObject({
      PROXY_AUTH_VOLUME: "existing-auth",
      REVIEWER_PORT: "3555",
    });
    expect(result.created).toBe(false);
  });

  it("records a configured local diagnostic retention and keeps it on later runs", () => {
    bootstrapState({ stateDir, envFile, retentionDays: "14" });
    bootstrapState({ stateDir, envFile });

    expect(readComposeSettings(envFile).DIAGNOSTIC_RETENTION_DAYS).toBe("14");
  });

  it("rejects a retention that is not a positive whole number of days", () => {
    for (const retentionDays of ["0", "-1", "2.5", "month"]) {
      expect(() => bootstrapState({ stateDir, envFile, retentionDays })).toThrow(
        /retention .*whole number of days/i,
      );
    }
  });

  it("refuses to guess when credential state is partial", () => {
    bootstrapState({ stateDir, envFile });
    rmSync(join(stateDir, "reviewer/proxy-key"), { force: true });

    expect(() => bootstrapState({ stateDir, envFile })).toThrow(/partial credential state/i);
  });

  it("refuses to run on a state directory others can read", () => {
    mkdirSync(stateDir, { mode: 0o755 });

    expect(() => bootstrapState({ stateDir, envFile })).toThrow(/permissions/i);
  });

  it("never reports secret values in its result", () => {
    const result = bootstrapState({ stateDir, envFile });
    const text = JSON.stringify(result);

    for (const secret of ["reviewer/proxy-key", "reviewer/eve-key"]) {
      expect(text).not.toContain(read(join(stateDir, secret)).trim());
    }
  });
});
