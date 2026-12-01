import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiagnostics } from "./diagnostics.ts";
import { EvidenceStore } from "./evidence-store.ts";
import { createEndpointModel } from "./model-endpoint.ts";

const SESSION = "wrun_01M83FCVRC6RR5JRVWCGHXSY03";
const scope = {
  runId: "run_0",
  attempt: 0,
  sessionId: SESSION,
  rootSessionId: SESSION,
  turnId: "turn_0",
};

let store: EvidenceStore;
let diagnostics: ReturnType<typeof createDiagnostics>;

beforeEach(() => {
  store = new EvidenceStore({ root: mkdtempSync(join(tmpdir(), "reviewer-diagnostics-")) });
  diagnostics = createDiagnostics(store);
});

/** Delivers an event the way Eve's instrumentation runtime does (shapes observed from Eve 1.3.0). */
async function deliver(event: { type: string } & Record<string, unknown>): Promise<void> {
  const handler = diagnostics.events[event.type as keyof typeof diagnostics.events] as
    | ((event: unknown) => unknown)
    | undefined;
  await handler?.(event);
}

async function completedTurn(): Promise<void> {
  await deliver({
    type: "session.started",
    sessionId: SESSION,
    rootSessionId: SESSION,
    agentName: "reviewer",
    channelKind: "channel:eve",
    channelAudience: "private",
    title: "attempt-7",
    idempotencyKey: `session:${SESSION}`,
  });
  await deliver({ type: "turn.started", sessionId: SESSION, turnId: "turn_0", sequence: 0 });
  await deliver({
    type: "delivery.consumed",
    sessionId: SESSION,
    turnId: "turn_0",
    deliveryId: "d-1",
    input: { message: "hello world" },
  });
  await deliver({
    type: "model.started",
    operation: {
      modelId: "gpt-6.1-sol",
      operationId: "ai.streamText",
      provider: "model-endpoint.chat",
    },
    scope,
  });
  await deliver({
    type: "model.call.settled",
    outcome: "completed",
    content: [{ type: "text", text: "Hello world" }],
    finishReason: "stop",
    responseModelId: "gpt-6.1-sol",
    usage: { inputTokens: 1, outputTokens: 2 },
    scope,
  });
  await deliver({ type: "model.settled", outcome: "completed", scope });
  await deliver({
    type: "turn.settled",
    outcome: "completed",
    sessionId: SESSION,
    turnId: "turn_0",
  });
}

describe("reviewer diagnostics from Eve lifecycle events", () => {
  it("records a completed turn as a session reference traceable by attempt", async () => {
    await completedTurn();

    expect(store.find("attempt-7")[0]).toMatchObject({
      sessionId: SESSION,
      attempt: "attempt-7",
      turns: 1,
      openTurns: 0,
      outcome: "completed",
      models: ["model-endpoint/gpt-6.1-sol"],
      failures: [],
    });
    const reply = store.events(SESSION).find((event) => event.type === "model.call.settled");
    expect(reply?.data).toMatchObject({
      outcome: "completed",
      content: [{ type: "text", text: "Hello world" }],
      usage: { inputTokens: 1, outputTokens: 2 },
    });
  });

  it("records the tools each provider call actually offered the model, by name only", async () => {
    await completedTurn();
    await deliver({
      type: "model.call.started",
      idempotencyKey: "call-0",
      model: { modelId: "gpt-6.1-sol", provider: "model-endpoint.chat" },
      input: {
        instructions: "You are the reviewer.",
        messages: [{ role: "user", content: "review" }],
        tools: [
          { type: "function", name: "read_diff", description: "Read a diff", inputSchema: {} },
          { type: "function", name: "list_changed_files", description: "List", inputSchema: {} },
        ],
      },
      scope,
    });

    const offered = store.events(SESSION).find((event) => event.type === "model.call.started");
    expect(offered?.data).toEqual({ runId: "run_0", tools: ["read_diff", "list_changed_files"] });
  });

  it("captures tool requests and results, including a failed tool call", async () => {
    await completedTurn();
    const capability = { kind: "tool", name: "read_diff" };
    await deliver({
      type: "call.requested",
      callId: "call_1",
      toolName: "read_diff",
      capability,
      frameworkTool: false,
      input: { path: "src/payments.py" },
      scope,
      idempotencyKey: "tool:1",
    });
    await deliver({
      type: "call.settled",
      outcome: "completed",
      output: { lines: 12 },
      durationMs: 5,
      scope,
      idempotencyKey: "tool:1",
    });
    await deliver({
      type: "call.requested",
      callId: "call_2",
      toolName: "read_diff",
      capability,
      frameworkTool: false,
      input: { path: "missing.py" },
      scope,
      idempotencyKey: "tool:2",
    });
    await deliver({
      type: "call.settled",
      outcome: "failed",
      error: new Error("file not found: missing.py"),
      scope,
      idempotencyKey: "tool:2",
    });

    const calls = store.events(SESSION).filter((event) => event.type.startsWith("call."));
    expect(calls.map((event) => event.data)).toEqual([
      {
        key: "tool:1",
        callId: "call_1",
        toolName: "read_diff",
        capability,
        input: { path: "src/payments.py" },
      },
      { key: "tool:1", outcome: "completed", output: { lines: 12 }, durationMs: 5 },
      {
        key: "tool:2",
        callId: "call_2",
        toolName: "read_diff",
        capability,
        input: { path: "missing.py" },
      },
      {
        key: "tool:2",
        outcome: "failed",
        failure: { category: "tool", name: "Error", message: "file not found: missing.py" },
      },
    ]);
    expect(store.find(SESSION)[0]).toMatchObject({
      calls: 2,
      failures: [{ type: "call.settled", category: "tool", message: "file not found: missing.py" }],
    });
  });
});

describe("failure diagnostics", () => {
  let endpoint: Server | undefined;

  afterEach(
    () => new Promise<void>((resolve) => (endpoint ? endpoint.close(() => resolve()) : resolve())),
  );

  /** Stub OpenAI-compatible model endpoint: accepts one client key and serves one model. */
  async function stubEndpoint(): Promise<string> {
    endpoint = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { model } = JSON.parse(body) as { model: string };
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer good-key") {
        res.writeHead(401).end(JSON.stringify({ error: { message: "Invalid API key" } }));
      } else {
        res
          .writeHead(404)
          .end(JSON.stringify({ error: { message: `unknown provider for model ${model}` } }));
      }
    });
    await new Promise<void>((resolve) => endpoint?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
  }

  /** Runs a real model call through the model endpoint route and returns the error it raises. */
  async function modelError(baseURL: string, key: string | null): Promise<unknown> {
    const dir = mkdtempSync(join(tmpdir(), "reviewer-key-"));
    const keyFile = join(dir, "model-key");
    if (key !== null) writeFileSync(keyFile, `${key}\n`);
    const model = createEndpointModel({ baseURL, modelId: "gpt-unavailable", keyFile });
    try {
      await generateText({ model, prompt: "hello", maxRetries: 0 });
    } catch (error) {
      return error;
    }
    throw new Error("expected the model call to fail");
  }

  async function failedTurn(sessionId: string, error: unknown): Promise<void> {
    const failedScope = { ...scope, sessionId, rootSessionId: sessionId };
    await deliver({ type: "turn.started", sessionId, turnId: "turn_0", sequence: 0 });
    await deliver({ type: "model.call.settled", outcome: "failed", error, scope: failedScope });
    await deliver({ type: "model.settled", outcome: "failed", error, scope: failedScope });
    await deliver({ type: "turn.settled", outcome: "failed", error, sessionId, turnId: "turn_0" });
    await deliver({ type: "session.ended", outcome: "failed", error, sessionId, turnId: "turn_0" });
  }

  it("distinguishes rejected credentials, missing configuration and inference failures", async () => {
    const url = await stubEndpoint();
    await failedTurn("wrun_auth", await modelError(url, "stale-key"));
    await failedTurn("wrun_config", await modelError(url, null));
    await failedTurn("wrun_inference", await modelError(url, "good-key"));

    const failures = (id: string) =>
      store.find(id)[0]?.failures.map(({ category, statusCode }) => ({ category, statusCode }));
    expect(failures("wrun_auth")).toEqual([{ category: "auth", statusCode: 401 }]);
    expect(failures("wrun_config")).toEqual([{ category: "config", statusCode: undefined }]);
    expect(failures("wrun_inference")).toEqual([{ category: "inference", statusCode: 404 }]);
    expect(store.find("wrun_inference")[0]?.failures[0]?.message).toBe(
      "unknown provider for model gpt-unavailable",
    );
    expect(store.find("wrun_inference")[0]?.outcome).toBe("failed");
  });

  it("reports the session as failed when Eve cancels the turn and ends the session", async () => {
    const url = await stubEndpoint();
    const error = await modelError(url, "stale-key");
    const failedScope = { ...scope, sessionId: "wrun_cancel", rootSessionId: "wrun_cancel" };
    await deliver({
      type: "turn.started",
      sessionId: "wrun_cancel",
      turnId: "turn_0",
      sequence: 0,
    });
    await deliver({ type: "model.call.settled", outcome: "failed", error, scope: failedScope });
    await deliver({
      type: "turn.settled",
      outcome: "cancelled",
      sessionId: "wrun_cancel",
      turnId: "turn_0",
    });
    await deliver({ type: "session.ended", outcome: "failed", error, sessionId: "wrun_cancel" });

    expect(store.find("wrun_cancel")[0]).toMatchObject({
      outcome: "failed",
      openTurns: 0,
      failures: [{ category: "auth" }],
    });
  });
});

describe("diagnostic persistence", () => {
  it("reports unwritable evidence as a persistence failure without failing the turn", async () => {
    const blocked = join(mkdtempSync(join(tmpdir(), "reviewer-blocked-")), "file");
    writeFileSync(blocked, "");
    const reports: string[] = [];
    const broken = createDiagnostics(new EvidenceStore({ root: blocked }), {
      report: (message) => reports.push(message),
    });

    await expect(
      Promise.resolve(
        broken.events["turn.started"]?.(
          { type: "turn.started", sessionId: SESSION, turnId: "turn_0", sequence: 0 } as never,
          {} as never,
        ),
      ),
    ).resolves.toBeUndefined();
    expect(reports).toEqual([
      expect.stringMatching(/^\[diagnostics\] persistence failure: .*\(ENOTDIR\)/),
    ]);
  });
});
