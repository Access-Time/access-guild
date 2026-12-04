import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DockerClient } from "../docker/client.ts";
import type { Agent } from "../machine/agents.ts";
import { agentModel, type ComposeSettings } from "../machine/state.ts";
import {
  agentUrl,
  execNodeInAgent,
  observeAgent,
  runningModel,
} from "../runtime/agent-container.ts";
import { EveClient, type Turn } from "../runtime/eve-client.ts";

const HELLO = "hello world";

const modelApiProbe = z.object({
  missing: z.number(),
  malformed: z.number(),
  authorized: z.number(),
  models: z.array(z.object({ id: z.string(), owned_by: z.string().optional() })),
});

const MODEL_API_PROBE = `
import { readFileSync } from "node:fs";
const url = process.env.MODEL_API_URL + "/models";
const key = readFileSync(process.env.MODEL_KEY_FILE, "utf8").trim();
const status = async (headers) => (await fetch(url, { headers })).status;
const missing = await status({});
const malformed = await status({ authorization: "Bearer " + key.slice(0, -2) + "xx" });
const response = await fetch(url, { headers: { authorization: "Bearer " + key } });
const models = response.ok ? (await response.json()).data.map(({ id, owned_by }) => ({ id, owned_by })) : [];
console.log(JSON.stringify({ missing, malformed, authorized: response.status, models }));
`;

export interface VerifyOptions {
  agents: readonly Agent[];
  say: (line: string) => void;
  readyMs?: number;
}

type CheckRecorder = (name: string, pass: boolean, detail?: unknown) => boolean;

export async function verify(
  docker: DockerClient,
  settings: ComposeSettings,
  options: VerifyOptions,
): Promise<boolean> {
  let passed = options.agents.length > 0;
  for (const agent of options.agents) {
    passed = (await verifyAgent(docker, settings, agent, options)) && passed;
  }
  options.say(passed ? "Overall: PASS" : "Overall: FAIL");
  return passed;
}

async function verifyAgent(
  docker: DockerClient,
  settings: ComposeSettings,
  agent: Agent,
  { say, readyMs }: VerifyOptions,
): Promise<boolean> {
  const model = agentModel(settings, agent);
  const url = agentUrl(settings, agent);
  let passed = true;
  const record: CheckRecorder = (name, pass, detail) => {
    passed &&= pass;
    const suffix = detail === undefined ? "" : `  ${JSON.stringify(detail)}`;
    say(`${pass ? "PASS" : "FAIL"}  ${agent.role}: ${name}${suffix}`);
    return pass;
  };

  say(`${agent.role} ${url}; selected model model-api/${model}`);
  const observed = observeAgent(docker, agent);
  if (!record("is running", observed.kind !== "stopped", { state: observed.kind })) {
    return false;
  }
  if (!record("Eve API is ready", await new EveClient(url, undefined).becomesReady(readyMs))) {
    return false;
  }

  const running = runningModel(docker, agent);
  record("running image built for the selected model", running === model, {
    selected: model,
    running: running ?? null,
  });

  const status = observed.kind === "reporting" ? observed.status : undefined;
  record(
    "lifecycle is running, draining, paused or off, not blocked",
    status !== undefined && ["running", "draining", "paused", "off"].includes(status.state),
    {
      state: status?.state ?? observed.kind,
      ...(observed.kind === "unknown" ? { reason: observed.reason } : {}),
      problems: status?.problems ?? [],
    },
  );

  if (modelApiAccess(docker, settings, agent, model, record)) {
    await helloWorldTurn(settings, agent, url, model, record);
  }
  return passed;
}

async function helloWorldTurn(
  settings: ComposeSettings,
  agent: Agent,
  url: string,
  model: string,
  record: CheckRecorder,
): Promise<void> {
  const name = "an authenticated Eve turn runs through the model API";
  let turn: Turn;
  try {
    const operatorKey = readFileSync(join(settings.FACTORY_STATE_DIR, agent.eveKeyFile), "utf8");
    const operator = new EveClient(url, `Bearer ${operatorKey.trim()}`);
    turn = await operator.readTurn(await operator.startTurn(HELLO));
  } catch (error) {
    record(name, false, { error: (error as Error).message.split("\n")[0] });
    return;
  }
  record(
    name,
    turn.outcome === "completed" && turn.reply === "Hello world" && ranOnModel(turn, model),
    {
      sessionId: turn.sessionId,
      outcome: turn.outcome,
      reply: turn.reply,
      modelIds: turn.modelIds,
      failures: turn.failures,
    },
  );
}

function modelApiAccess(
  docker: DockerClient,
  settings: ComposeSettings,
  agent: Agent,
  model: string,
  record: CheckRecorder,
): boolean {
  let probe: z.infer<typeof modelApiProbe>;
  try {
    probe = execNodeInAgent(docker, agent, MODEL_API_PROBE, modelApiProbe);
  } catch (error) {
    return record("reaches the model API", false, {
      url: settings.MODEL_API_URL,
      hint: "Start the model API and check MODEL_API_URL (`pnpm factory model-api`).",
      error: (error as Error).message.split("\n")[0],
    });
  }
  record("model API rejects a missing client key", probe.missing === 401, {
    status: probe.missing,
  });
  record("model API rejects a malformed client key", probe.malformed === 401, {
    status: probe.malformed,
  });
  const route = probe.models.find((entry) => entry.id === model);
  const served = probe.authorized === 200 && !!route;
  return record("model API serves the selected model to this machine's key", served, {
    status: probe.authorized,
    model,
    owner: route?.owned_by ?? null,
    hint: served
      ? undefined
      : "Check the client key and the provider login where the model API runs.",
  });
}

export function ranOnModel(turn: Pick<Turn, "modelIds">, model: string): boolean {
  const canonical = (id: string) => id.replaceAll(".", "-");
  const expected = canonical(`model-api/${model}`);
  return turn.modelIds.length > 0 && turn.modelIds.every((id) => canonical(id) === expected);
}
