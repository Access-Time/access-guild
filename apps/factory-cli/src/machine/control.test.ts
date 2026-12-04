import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentIntent } from "@access-guild/contracts/agent-control";
import { describe, expect, it } from "vitest";
import { agentOf } from "./agents.ts";
import { intentFile, writeIntent } from "./control.ts";

const REVIEWER = agentOf("reviewer");

describe("the operator's intent file", () => {
  it("keeps a pause, stamped, privately, with no temporary file left behind", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "control-"));

    const written = writeIntent(stateDir, REVIEWER, { intent: "paused", held: "release" });

    const path = intentFile(stateDir, REVIEWER);
    expect(agentIntent.parse(JSON.parse(readFileSync(path, "utf8")))).toEqual(written);
    expect(written.at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(readdirSync(join(stateDir, REVIEWER.controlDir))).toEqual(["intent.json"]);
  });
});
