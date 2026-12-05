import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Reader } from "../src/read-log.ts";

export const OPERATOR_KEY = "operator-key-for-tests";

export type ScriptedTool = (
  input: unknown,
  attemptId: string | null,
  reader: Reader,
) => Promise<unknown>;

export interface ScriptedTurn {
  calls?: { name: string; input: object; agent?: string }[];
  result?: unknown;
  reply?: string;
  outcome?: "completed" | "failed";
  error?: { code: string; message: string };
  hang?: boolean;
}

export interface ScriptedMessage {
  sessionId: string;
  turn: number;
  at: string;
  message: string;
  attempt?: string;
  outputSchema?: unknown;
}

export interface ScriptedEve {
  url: string;
  keyFile: string;
  messages: ScriptedMessage[];
  sessions: string[];
  requests: string[];
  close(): Promise<void>;
}

export async function startScriptedEve(
  tools: Readonly<Record<string, ScriptedTool>>,
  agent: string,
  script: (message: ScriptedMessage) => ScriptedTurn,
  options: {
    hang?: boolean;
    droppedStreams?: number;
    turnMs?: number;
  } = {},
): Promise<ScriptedEve> {
  const messages: ScriptedMessage[] = [];
  const sessions: string[] = [];
  const requests: string[] = [];
  const state = new Map<
    string,
    {
      attempt?: string;
      facts: object[];
      turns: number;
      running?: Promise<void>;
      hanging?: boolean;
    }
  >();
  let dropped = options.droppedStreams ?? 0;

  async function startTurn(sessionId: string, message: ScriptedMessage): Promise<void> {
    const session = state.get(sessionId);
    if (!session) return;
    if (options.turnMs === undefined) return runTurn(sessionId, message);
    const delay = options.turnMs;
    const previous = session.running ?? Promise.resolve();
    session.running = previous.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      await runTurn(sessionId, message);
    });
  }

  async function runTurn(sessionId: string, message: ScriptedMessage): Promise<void> {
    const session = state.get(sessionId);
    if (!session) return;
    const turn = script(message);
    if (turn.hang) {
      session.hanging = true;
      return;
    }
    const facts: object[] = [{ type: "turn.started", data: { sequence: session.turns } }];
    let n = 0;
    for (const { name, input, agent: caller } of turn.calls ?? []) {
      const callId = `call_${sessionId}_${session.turns}_${n++}`;
      facts.push({
        type: "call.requested",
        data: { callId, capability: { kind: "tool", name }, input },
      });
      const handler = tools[name];
      try {
        if (!handler) throw new Error(`Tool ${name} is not available`);
        const output = await handler(input, session.attempt ?? null, {
          agent: caller ?? agent,
          sessionId: caller && caller !== agent ? `${sessionId}_${caller}` : sessionId,
        });
        facts.push({ type: "call.settled", data: { callId, outcome: "completed", output } });
      } catch (error) {
        facts.push({
          type: "call.settled",
          data: { callId, outcome: "failed", error: { message: (error as Error).message } },
        });
      }
    }
    if (turn.reply) {
      facts.push({
        type: "content.completed",
        data: { kind: "text", phase: "reply", value: turn.reply },
      });
    }
    if (turn.result !== undefined) {
      facts.push({ type: "content.completed", data: { kind: "result", value: turn.result } });
    }
    facts.push({
      type: "turn.settled",
      data: { outcome: turn.outcome ?? "completed", ...(turn.error ? { error: turn.error } : {}) },
    });
    session.facts.push(...facts);
    session.turns++;
  }

  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/eve/v1/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${OPERATOR_KEY}`) {
      res.writeHead(401).end();
      return;
    }
    requests.push(`${req.method} ${req.url}`);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (req.method === "POST" && req.url === "/eve/v1/session") {
      const sessionId = `ses_${sessions.length + 1}`;
      sessions.push(sessionId);
      const attempt = (body.clientContext as { attempt?: string } | undefined)?.attempt;
      state.set(sessionId, { ...(attempt ? { attempt } : {}), facts: [], turns: 0 });
      const message: ScriptedMessage = {
        sessionId,
        turn: 0,
        at: new Date().toISOString(),
        message: String(body.message ?? ""),
        ...(attempt ? { attempt } : {}),
        ...(body.outputSchema ? { outputSchema: body.outputSchema } : {}),
      };
      messages.push(message);
      if (!options.hang) await startTurn(sessionId, message);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ sessionId }));
      return;
    }
    const [, sessionId = "", action = ""] =
      /^\/eve\/v1\/session\/([^/?]+)(?:\/([a-z]+))?/.exec(req.url ?? "") ?? [];
    const session = state.get(sessionId);
    if (!session) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "session_not_found" }));
      return;
    }
    if (req.method === "POST" && !action) {
      const message: ScriptedMessage = {
        sessionId,
        turn: session.turns,
        at: new Date().toISOString(),
        message: String(body.message ?? ""),
        ...(session.attempt ? { attempt: session.attempt } : {}),
        ...(body.outputSchema ? { outputSchema: body.outputSchema } : {}),
      };
      messages.push(message);
      await startTurn(sessionId, message);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.setHeader("content-type", "application/x-ndjson");
    await session.running;
    if (options.hang || session.hanging) {
      res.write(
        `${JSON.stringify({ facts: [{ type: "turn.started", data: { sequence: 0 } }] })}\n`,
      );
      return;
    }
    let facts = session.facts;
    if (dropped > 0) {
      dropped--;
      facts = facts.slice(0, -1);
    }
    res.end(`${facts.map((fact) => JSON.stringify({ facts: [fact] })).join("\n")}\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const keyFile = join(mkdtempSync(join(tmpdir(), "eve-key-")), "eve-key");
  writeFileSync(keyFile, `${OPERATOR_KEY}\n`);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    keyFile,
    messages,
    sessions,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
