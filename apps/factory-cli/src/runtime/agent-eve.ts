import { z } from "zod";
import type { DockerClient } from "../docker/client.ts";
import type { Agent } from "../machine/agents.ts";

export interface Turn {
  sessionId: string;
  outcome: string | null;
  reply: string;
  modelIds: string[];
  failures: { type: string; message: string }[];
}

const NODE_SCRIPT = ["node", "--input-type=module", "-"] as const;
const HEALTH_TIMEOUT_MS = 2_000;
const TURN_TIMEOUT_MS = 180_000;

const EVE_API = `const eve = "http://127.0.0.1:" + (process.env.PORT || "3000") + "/eve/v1";`;

const HEALTH_SCRIPT = `${EVE_API}
try {
  const response = await fetch(eve + "/health", { signal: AbortSignal.timeout(${HEALTH_TIMEOUT_MS}) });
  console.log(JSON.stringify(await response.json()));
} catch {
  console.log("{}");
}
`;

function turnScript(message: string, timeoutMs: number): string {
  return `import { readFileSync } from "node:fs";
${EVE_API}
const print = (result) => console.log(JSON.stringify(result));
try {
  const authorization = "Bearer " + readFileSync(process.env.EVE_KEY_FILE, "utf8").trim();
  const headers = { "content-type": "application/json", authorization };
  const created = await fetch(eve + "/session", {
    method: "POST",
    headers,
    body: JSON.stringify({ message: ${JSON.stringify(message)} }),
  });
  if (!created.ok) {
    print({ error: "Session creation failed: HTTP " + created.status });
  } else {
    const { sessionId } = await created.json();
    const stream = await fetch(eve + "/session/" + sessionId + "/stream", {
      headers,
      signal: AbortSignal.timeout(${timeoutMs}),
    });
    if (!stream.ok || !stream.body) {
      print({ error: "Session stream failed: HTTP " + stream.status });
    } else {
      const records = [];
      const decoder = new TextDecoder();
      let buffer = "";
      read: for await (const chunk of stream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let newline = buffer.indexOf("\\n"); newline >= 0; newline = buffer.indexOf("\\n")) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const record = JSON.parse(line);
          records.push(record);
          if (Array.isArray(record.facts) && record.facts.some((fact) => fact.type === "turn.settled")) {
            break read;
          }
        }
      }
      print({ sessionId, records });
    }
  }
} catch (error) {
  print({ error: error instanceof Error ? error.message : String(error) });
}
`;
}

const health = z.object({ status: z.string().optional() });
const fact = z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) });
type Fact = z.infer<typeof fact>;
const streamRecord = z.object({ facts: z.array(fact).optional() });
const turnAnswer = z.union([
  z.object({ error: z.string() }),
  z.object({ sessionId: z.string(), records: z.array(z.unknown()) }),
]);

export function eveHealth(docker: DockerClient, agent: Agent): string | undefined {
  const answer = docker.compose.tryExec(agent.service, NODE_SCRIPT, HEALTH_SCRIPT);
  if (!answer.ok) return undefined;
  try {
    return health.parse(JSON.parse(answer.stdout)).status;
  } catch {
    return undefined;
  }
}

export async function eveBecomesReady(
  docker: DockerClient,
  agent: Agent,
  timeoutMs = 90_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (eveHealth(docker, agent) === "ready") return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export function eveTurn(
  docker: DockerClient,
  agent: Agent,
  message: string,
  timeoutMs = TURN_TIMEOUT_MS,
): Turn {
  const output = docker.compose.exec(agent.service, NODE_SCRIPT, turnScript(message, timeoutMs));
  const answer = turnAnswer.parse(JSON.parse(output));
  if ("error" in answer) throw new Error(answer.error);
  return turnOf(answer.sessionId, answer.records);
}

function turnOf(sessionId: string, records: readonly unknown[]): Turn {
  const turn: Turn = { sessionId, outcome: null, reply: "", modelIds: [], failures: [] };
  const replies: string[] = [];
  for (const record of records) {
    for (const each of streamRecord.parse(record).facts ?? []) collect(each, turn, replies);
    if (turn.outcome !== null) break;
  }
  turn.reply = replies.join("\n").trim();
  return turn;
}

function collect(fact: Fact, turn: Turn, replies: string[]): void {
  const { type, data } = fact;
  if (type === "model.started" && typeof data.modelId === "string")
    turn.modelIds.push(data.modelId);
  if (type === "content.completed" && data.kind === "text" && data.phase === "reply") {
    replies.push(String(data.value ?? ""));
  }
  if (data.outcome === "failed" && data.error && typeof data.error === "object") {
    const error = data.error as Record<string, unknown>;
    turn.failures.push({
      type,
      message: `${String(error.code ?? "ERROR")}: ${String(error.message ?? "").slice(0, 300)}`,
    });
  }
  if (type === "turn.settled") turn.outcome = String(data.outcome);
}
