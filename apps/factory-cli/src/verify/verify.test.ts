import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentStatusOf, type FakeService, fakeDocker } from "../../testing/fake-docker.ts";
import { type Agent, agentOf } from "../machine/agents.ts";
import type { ComposeSettings } from "../machine/state.ts";
import { ranOnModel, verify } from "./verify.ts";

const REVIEWER = agentOf("reviewer");
const MODEL = REVIEWER.defaultModel;
const SECOND: Agent = {
  ...REVIEWER,
  service: "second",
  portSetting: "SECOND_PORT",
  eveKeyFile: "second/eve-key",
};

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

let stateDir: string;
let server: Server | undefined;
let sessions: number;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "factory-verify-"));
  sessions = 0;
  for (const agent of [REVIEWER, SECOND]) {
    const keyFile = join(stateDir, agent.eveKeyFile);
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, "eve-key\n");
  }
});

afterEach(() => {
  server?.close();
  server = undefined;
  rmSync(stateDir, { recursive: true, force: true });
});

async function eve(session: { status: number } | { records: unknown[] }): Promise<string> {
  const started = createServer((request, response) => {
    if (request.url === "/eve/v1/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (request.method === "POST" && request.url === "/eve/v1/session") {
      sessions += 1;
      if ("status" in session) {
        response.writeHead(session.status).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ sessionId: "ses_1" }));
      return;
    }
    if ("records" in session && request.url === "/eve/v1/session/ses_1/stream") {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      for (const record of session.records) response.write(`${JSON.stringify(record)}\n`);
      response.end();
      return;
    }
    response.writeHead(404).end();
  });
  server = started;
  await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
  return String((started.address() as AddressInfo).port);
}

function settingsFor(port: string): ComposeSettings {
  return { FACTORY_STATE_DIR: stateDir, [REVIEWER.portSetting]: port } as ComposeSettings;
}

const working = (state: Parameters<typeof agentStatusOf>[0] = "paused"): FakeService => ({
  kind: "reporting",
  status: () => agentStatusOf(state),
  model: MODEL,
});

async function run(
  services: Record<string, FakeService>,
  port: string,
  probe: unknown = servedProbe,
  agents: readonly Agent[] = [REVIEWER],
) {
  const lines: string[] = [];
  const { docker } = fakeDocker(services, () => JSON.stringify(probe));
  const passed = await verify(docker, settingsFor(port), {
    agents,
    say: (line) => lines.push(line),
    readyMs: 0,
  });
  return { passed, output: lines.join("\n") };
}

describe("verify", () => {
  it("passes a paused agent whose model API and Eve turn work", async () => {
    const port = await eve({ records: helloWorld });

    const { passed, output } = await run({ reviewer: working() }, port);

    expect(output).not.toContain("FAIL");
    expect(output).toContain(
      "PASS  reviewer: an authenticated Eve turn runs through the model API",
    );
    expect(passed).toBe(true);
  });

  it("records a refused Eve session as a failed check and still checks the next agent", async () => {
    const port = await eve({ status: 401 });

    const { passed, output } = await run({ reviewer: working() }, port, servedProbe, [
      REVIEWER,
      SECOND,
    ]);

    expect(output).toMatch(/FAIL {2}reviewer: an authenticated Eve turn .*HTTP 401/);
    expect(output).toContain("FAIL  reviewer: is running");
    expect(output).toContain("Overall: FAIL");
    expect(passed).toBe(false);
  });

  it("fails a model API that serves a missing key, and makes no Eve turn when the model is not served", async () => {
    const port = await eve({ records: helloWorld });

    const { passed, output } = await run({ reviewer: working() }, port, {
      ...servedProbe,
      missing: 200,
      models: [{ id: "another-model" }],
    });

    expect(output).toContain("FAIL  reviewer: model API rejects a missing client key");
    expect(output).toContain("FAIL  reviewer: model API serves the selected model");
    expect(sessions).toBe(0);
    expect(passed).toBe(false);
  });

  it("fails a blocked agent and names its problems", async () => {
    const port = await eve({ records: helloWorld });
    const blocked: FakeService = {
      kind: "reporting",
      status: () => agentStatusOf("blocked", "", ["workspace not writable"]),
      model: MODEL,
    };

    const { passed, output } = await run({ reviewer: blocked }, port);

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
