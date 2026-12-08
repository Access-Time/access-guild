import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const REPLY_TOOL = "eve__reply";

export interface ScriptedCall {
  name: string;
  input: object;
}

export interface ModelScript {
  rounds: ScriptedCall[][];
  reply: unknown;
}

export interface ModelApiDoubleOptions {
  key: string;
  scripts: Readonly<Record<string, ModelScript>>;
  host?: string;
  logFile?: string;
}

export interface ServedRequest {
  model: string;
  answer: string;
}

export interface ModelApiDouble {
  url: string;
  port: number;
  served: ServedRequest[];
  close(): Promise<void>;
}

interface Message {
  role: string;
  content?: unknown;
  tool_calls?: { function?: { name?: string } }[];
}

interface Completion {
  model?: string;
  messages?: Message[];
  tools?: { function?: { name?: string } }[];
  stream?: boolean;
}

type Answer = { kind: "text"; text: string } | { kind: "tools"; calls: ScriptedCall[] };

const USAGE = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };

function answerFor(script: ModelScript, request: Completion): Answer {
  const messages = request.messages ?? [];
  const offered = new Set((request.tools ?? []).map((tool) => tool.function?.name));
  if (!offered.has(REPLY_TOOL)) return { kind: "text", text: "OK" };
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  const turn = messages.slice(lastUser + 1).filter((message) => message.role === "assistant");
  const replied = turn.some((message) =>
    message.tool_calls?.some((call) => call.function?.name === REPLY_TOOL),
  );
  if (replied) return { kind: "text", text: "Done." };
  const round = script.rounds[turn.length];
  if (round === undefined) {
    return { kind: "tools", calls: [{ name: REPLY_TOOL, input: script.reply as object }] };
  }
  const missing = round.find((call) => !offered.has(call.name));
  if (missing) throw new Error(`the agent does not offer the tool ${missing.name}`);
  return { kind: "tools", calls: round };
}

function toolCalls(calls: ScriptedCall[], id: string) {
  return calls.map((call, index) => ({
    index,
    id: `call_${id}_${index}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.input) },
  }));
}

function sendCompletion(res: ServerResponse, model: string, answer: Answer, id: string): void {
  const message =
    answer.kind === "text"
      ? { role: "assistant", content: answer.text }
      : {
          role: "assistant",
          content: null,
          tool_calls: toolCalls(answer.calls, id).map(({ index: _, ...call }) => call),
        };
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      id: `chatcmpl-${id}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: answer.kind === "text" ? "stop" : "tool_calls",
        },
      ],
      usage: USAGE,
    }),
  );
}

function streamCompletion(res: ServerResponse, model: string, answer: Answer, id: string): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const base = {
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  };
  const send = (chunk: object) => res.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
  const delta =
    answer.kind === "text"
      ? { role: "assistant", content: answer.text }
      : { role: "assistant", tool_calls: toolCalls(answer.calls, id) };
  send({ choices: [{ index: 0, delta, finish_reason: null }] });
  send({
    choices: [
      { index: 0, delta: {}, finish_reason: answer.kind === "text" ? "stop" : "tool_calls" },
    ],
  });
  send({ choices: [], usage: USAGE });
  res.end("data: [DONE]\n\n");
}

function fail(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

export async function startModelApiDouble(options: ModelApiDoubleOptions): Promise<ModelApiDouble> {
  const served: ServedRequest[] = [];
  let requests = 0;
  const log = (entry: object) => {
    if (options.logFile) appendFileSync(options.logFile, `${JSON.stringify(entry)}\n`);
  };

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      fail(res, 404, `no route ${req.method} ${req.url}`);
      return;
    }
    if (req.headers.authorization !== `Bearer ${options.key}`) {
      fail(res, 401, "invalid client key");
      return;
    }
    const request = JSON.parse(await readBody(req)) as Completion;
    const model = request.model ?? "";
    const id = String(++requests);
    const script = options.scripts[model];
    if (!script) {
      log({ id, model, error: "unknown model" });
      fail(res, 404, `the model ${model} does not exist`);
      return;
    }
    let answer: Answer;
    try {
      answer = answerFor(script, request);
    } catch (error) {
      log({ id, model, error: (error as Error).message, request });
      fail(res, 400, (error as Error).message);
      return;
    }
    const label = answer.kind === "text" ? "text" : answer.calls.map((call) => call.name).join(",");
    served.push({ model, answer: label });
    log({ id, model, stream: request.stream === true, answer: label, request });
    if (request.stream) streamCompletion(res, model, answer, id);
    else sendCompletion(res, model, answer, id);
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    served,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
