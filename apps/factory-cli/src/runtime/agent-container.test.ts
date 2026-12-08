import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type EveDouble, nodeInAgent, startEveDouble } from "../../testing/eve-double.ts";
import {
  agentStatusOf,
  type FakeService,
  type FakeServices,
  fakeDocker,
} from "../../testing/fake-docker.ts";
import { type Agent, agentOf } from "../machine/agents.ts";
import { type ComposeSettings, IMAGE_NODE_ID, MODEL_KEY_FILE } from "../machine/state.ts";
import { agentStatusReport, startAgents } from "./agent-container.ts";

const REVIEWER = agentOf("reviewer");
const SECOND: Agent = { ...REVIEWER, service: "second", modelSetting: "SECOND_MODEL" };
const MODEL = "test-model";
const FAST = { readyMs: 0, status: { timeoutMs: 2_000, pollMs: 5 } };

let eve: EveDouble;
let stateDir: string;
let settings: ComposeSettings;

beforeAll(async () => {
  eve = await startEveDouble({ health: "ready" });
});

afterAll(async () => {
  await eve.close();
});

const agents = (services: FakeServices) => fakeDocker(services, eve.inAgent);

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "factory-start-"));
  writeFileSync(join(stateDir, MODEL_KEY_FILE), "model-key\n", { mode: 0o400 });
  mkdirSync(join(stateDir, "reviewer"));
  writeFileSync(join(stateDir, REVIEWER.machineKeyFile), `agm_${"A".repeat(43)}\n`, {
    mode: 0o400,
  });
  settings = {
    FACTORY_STATE_DIR: stateDir,
    FACTORY_UID: String(process.getuid?.() ?? IMAGE_NODE_ID),
    FACTORY_GID: String(process.getgid?.() ?? IMAGE_NODE_ID),
    MODEL_API_URL: "https://models.example.test/v1",
    HUB_URL: "https://happy-otter-123.convex.cloud",
    [REVIEWER.modelSetting]: MODEL,
    [SECOND.modelSetting]: MODEL,
  };
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

function reporting(
  state: Parameters<typeof agentStatusOf>[0],
  problems: string[] = [],
): FakeService {
  return {
    kind: "reporting",
    model: MODEL,
    status: () => agentStatusOf(state, "default", problems),
  };
}

describe("startAgents", () => {
  it("checks every agent after one is blocked, and gives each its own outcome", async () => {
    const { docker, events } = agents({
      reviewer: reporting("blocked", ["workspace not writable"]),
      second: reporting("running"),
    });

    const outcomes = await startAgents(docker, settings, { agents: [REVIEWER, SECOND], ...FAST });

    expect(events[0]).toBe("up reviewer second");
    expect(outcomes).toMatchObject([
      { kind: "blocked", status: { problems: ["workspace not writable"] } },
      { kind: "ready", status: { state: "running" }, model: MODEL },
    ]);
  });

  it("starts only the agents that have a machine key", async () => {
    const { docker, events } = agents({ reviewer: reporting("running") });

    const outcomes = await startAgents(docker, settings, {
      agents: [REVIEWER, agentOf("explainer")],
      ...FAST,
    });

    expect(events[0]).toBe("up reviewer");
    expect(outcomes.map((outcome) => outcome.agent.role)).toEqual(["reviewer"]);
  });

  it("refuses to start, and starts nothing, when no agent has a machine key", async () => {
    const { docker, events } = fakeDocker({});
    rmSync(join(stateDir, REVIEWER.machineKeyFile));

    await expect(startAgents(docker, settings, FAST)).rejects.toThrow(/no agent has a machine key/);
    expect(events).toEqual([]);
  });

  it("reports an image built for another model, and goes on to the next agent", async () => {
    const { docker } = agents({
      reviewer: { kind: "reporting", model: "other-model", status: () => agentStatusOf("running") },
      second: reporting("paused"),
    });

    const outcomes = await startAgents(docker, settings, { agents: [REVIEWER, SECOND], ...FAST });

    expect(outcomes).toMatchObject([
      { kind: "model-mismatch", selected: MODEL, running: "other-model" },
      { kind: "ready", status: { state: "paused" } },
    ]);
  });

  it("reports an agent that stays starting as timed out, with its last state", async () => {
    const { docker } = agents({ reviewer: reporting("starting") });

    const [outcome] = await startAgents(docker, settings, {
      agents: [REVIEWER],
      readyMs: 0,
      status: { timeoutMs: 30, pollMs: 5 },
    });

    expect(outcome).toMatchObject({
      kind: "timed-out",
      last: { kind: "reporting", status: { state: "starting" } },
    });
  });

  it("reports an agent whose Eve never answers ready", async () => {
    const closed = nodeInAgent({ PORT: "1" });
    const { docker } = fakeDocker({ reviewer: reporting("running") }, closed);

    const [outcome] = await startAgents(docker, settings, { agents: [REVIEWER], ...FAST });

    expect(outcome).toMatchObject({ kind: "eve-not-ready", waitedMs: 0 });
  });
});

describe("agentStatusReport", () => {
  it("shows an agent with no machine key as off, with the fix", async () => {
    const { docker } = fakeDocker({});
    const explainer = agentOf("explainer");

    expect(await agentStatusReport(docker, settings, explainer)).toBe(
      "explainer: off (no machine key; run `pnpm factory machine-key explainer`)",
    );
  });

  it("shows an agent with a machine key with its health, lifecycle and model", async () => {
    const { docker } = agents({ reviewer: reporting("running") });

    expect(await agentStatusReport(docker, settings, REVIEWER)).toBe(
      "reviewer health: ready; running since 2026-12-04T00:00:00.000Z; model model-api/test-model",
    );
  });
});
