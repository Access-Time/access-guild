import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentBoardOptions,
  readMachineKey,
  boardSettings as settingsOf,
} from "./board-access.ts";

const REVIEWER: AgentBoardOptions = {
  role: "reviewer",
  deadline: { setting: "REVIEW_DEADLINE_MINUTES", defaultMinutes: 20 },
};
const EXPLAINER: AgentBoardOptions = {
  role: "explainer",
  deadline: { setting: "EXPLAIN_DEADLINE_MINUTES", defaultMinutes: 10 },
};
const boardSettings = (env: NodeJS.ProcessEnv) => settingsOf(env, REVIEWER);

const HUB_URL = "https://happy-otter-123.convex.cloud";

describe("hub settings of an agent", () => {
  it("leaves the worker off when no hub URL is configured", () => {
    expect(boardSettings({})).toBeNull();
    expect(boardSettings({ HUB_URL: " " })).toBeNull();
  });

  it("reaches the hub at HUB_URL with the role's own machine key file", () => {
    expect(boardSettings({ HUB_URL })).toEqual({
      hubUrl: HUB_URL,
      machineKeyFile: "/run/secrets/reviewer_machine_key",
      deadlineMs: 20 * 60_000,
    });
    expect(settingsOf({ HUB_URL }, EXPLAINER)).toEqual({
      hubUrl: HUB_URL,
      machineKeyFile: "/run/secrets/explainer_machine_key",
      deadlineMs: 10 * 60_000,
    });
    expect(boardSettings({ HUB_URL, MACHINE_KEY_FILE: "/keys/reviewer" })?.machineKeyFile).toBe(
      "/keys/reviewer",
    );
  });

  it("refuses a hub URL that is not https, except on loopback or host.docker.internal", () => {
    expect(() => boardSettings({ HUB_URL: "http://hub.example.com" })).toThrow(
      /HUB_URL must be https/,
    );
    expect(() => boardSettings({ HUB_URL: "not a url" })).toThrow(/HUB_URL is not a URL/);
    for (const local of [
      "http://127.0.0.1:3210",
      "http://localhost:3210",
      "http://[::1]:3210",
      "http://host.docker.internal:3210",
    ]) {
      expect(boardSettings({ HUB_URL: local })?.hubUrl).toBe(local);
    }
  });

  it("takes the deadline in whole minutes from the agent's setting, within the hub's bounds", () => {
    expect(boardSettings({ HUB_URL, REVIEW_DEADLINE_MINUTES: "45" })?.deadlineMs).toBe(45 * 60_000);
    for (const minutes of ["0", "121", "1.5", "soon"]) {
      expect(() => boardSettings({ HUB_URL, REVIEW_DEADLINE_MINUTES: minutes })).toThrow(
        `REVIEW_DEADLINE_MINUTES must be a whole number of minutes from 1 to 120 (got "${minutes}").`,
      );
    }
  });
});

describe("the machine key file", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("reads the machine key from the file", () => {
    dir = mkdtempSync(join(tmpdir(), "machine-key-"));
    const file = join(dir, "machine-key");
    writeFileSync(file, `agm_${"k".repeat(43)}\n`);
    expect(readMachineKey(file, "reviewer")).toBe(`agm_${"k".repeat(43)}`);
  });

  it("fails closed, naming the file and the fix but never the value, when the key is missing, empty or not a machine key", () => {
    dir = mkdtempSync(join(tmpdir(), "machine-key-"));
    const empty = join(dir, "empty");
    writeFileSync(empty, "\n");
    const wrong = join(dir, "wrong");
    writeFileSync(wrong, "not-a-machine-key-secret\n");

    expect(() => readMachineKey(join(dir as string, "absent"), "reviewer")).toThrow(
      /reviewer machine key file .*absent is unreadable \(ENOENT\).*pnpm factory machine-key reviewer/,
    );
    expect(() => readMachineKey(empty, "reviewer")).toThrow(/is empty.*machine-key reviewer/);
    expect(() => readMachineKey(wrong, "reviewer")).toThrow(/does not hold a machine key \(agm_/);
    expect(() => readMachineKey(wrong, "reviewer")).not.toThrow(/not-a-machine-key-secret/);
  });
});
