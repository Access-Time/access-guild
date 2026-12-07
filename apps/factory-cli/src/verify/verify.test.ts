import { afterEach, describe, expect, it } from "vitest";
import { type EveDouble, type EveSession, startEveDouble } from "../../testing/eve-double.ts";
import { agentStatusOf, type FakeService, fakeDocker } from "../../testing/fake-docker.ts";
import { type Agent, agentOf } from "../machine/agents.ts";
import type { ComposeSettings } from "../machine/state.ts";
import { ranOnModel, verify } from "./verify.ts";

const REVIEWER = agentOf("reviewer");
const MODEL = REVIEWER.defaultModel;
const SECOND: Agent = { ...REVIEWER, service: "second" };
const SETTINGS = { FACTORY_STATE_DIR: "/unused" } as ComposeSettings;

const servedProbe = {
  missing: 401,
  malformed: 401,
  authorized: 200,
  models: [{ id: MODEL, owned_by: "provider" }],
};

const fact = (type: string, data: Record<string, unknown>) => ({ facts: [{ type, data }] });
const helloWorld = [
  fact("model.started", { modelId: `model-api/${MODEL}` }),
  fact("content.completed", { kind: "text", phase: "reply", value: "Hello world" }),
  fact("turn.settled", { outcome: "completed" }),
];

let eve: EveDouble | undefined;

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

const working = (state: Parameters<typeof agentStatusOf>[0] = "paused"): FakeService => ({
  kind: "reporting",
  status: () => agentStatusOf(state),
  model: MODEL,
});

async function run(
  services: Record<string, FakeService>,
  session: EveSession,
  probe: unknown = servedProbe,
  agents: readonly Agent[] = [REVIEWER],
) {
  const double = await startEveDouble({ session });
  eve = double;
  const lines: string[] = [];
  const { docker } = fakeDocker(services, (service, input) =>
    input?.includes("MODEL_API_URL") ? JSON.stringify(probe) : double.inAgent(service, input),
  );
  const passed = await verify(docker, SETTINGS, {
    agents,
    say: (line) => lines.push(line),
    readyMs: 0,
  });
  return { passed, output: lines.join("\n"), sessions: (await double.seen()).sessions };
}

describe("verify", () => {
  it("passes a paused agent whose model API and Eve turn work", async () => {
    const { passed, output } = await run({ reviewer: working() }, { records: helloWorld });

    expect(output).not.toContain("FAIL");
    expect(output).toContain(
      "PASS  reviewer: an authenticated Eve turn runs through the model API",
    );
    expect(passed).toBe(true);
  });

  it("records a refused Eve session as a failed check and still checks the next agent", async () => {
    const { passed, output } = await run({ reviewer: working() }, { status: 401 }, servedProbe, [
      REVIEWER,
      SECOND,
    ]);

    expect(output).toMatch(/FAIL {2}reviewer: an authenticated Eve turn .*HTTP 401/);
    expect(output).toContain("FAIL  reviewer: is running");
    expect(output).toContain("Overall: FAIL");
    expect(passed).toBe(false);
  });

  it("fails a model API that serves a missing key, and makes no Eve turn when the model is not served", async () => {
    const { passed, output, sessions } = await run(
      { reviewer: working() },
      { records: helloWorld },
      { ...servedProbe, missing: 200, models: [{ id: "another-model" }] },
    );

    expect(output).toContain("FAIL  reviewer: model API rejects a missing client key");
    expect(output).toContain("FAIL  reviewer: model API serves the selected model");
    expect(sessions).toBe(0);
    expect(passed).toBe(false);
  });

  it("fails a blocked agent and names its problems", async () => {
    const blocked: FakeService = {
      kind: "reporting",
      status: () => agentStatusOf("blocked", "", ["workspace not writable"]),
      model: MODEL,
    };

    const { passed, output } = await run({ reviewer: blocked }, { records: helloWorld });

    expect(output).toMatch(/FAIL {2}reviewer: lifecycle is .*workspace not writable/);
    expect(passed).toBe(false);
  });
});

describe("ranOnModel", () => {
  it("accepts the dotted version Eve's replayed stream gives for a dashed model id", () => {
    const turn = {
      modelIds: ["model-api/claude-opus-5-5", "model-api/claude-opus-5.5"],
    };
    expect(ranOnModel(turn, "claude-opus-5-5")).toBe(true);
  });

  it("refuses another model, and a turn with no model run", () => {
    expect(ranOnModel({ modelIds: ["model-api/gpt-6.2-sol"] }, "claude-opus-5-5")).toBe(false);
    expect(ranOnModel({ modelIds: [] }, "claude-opus-5-5")).toBe(false);
  });
});
