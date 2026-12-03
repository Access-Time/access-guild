import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkModel,
  createEndpointModel,
  ModelCheckRefused,
  ModelUnavailable,
} from "./model-endpoint.ts";

/** How the reviewer names itself and its model setting in model check messages. */
const CHECKED_AS = { agent: "reviewer", modelSetting: "REVIEWER_MODEL" };

interface Seen {
  authorization: string | undefined;
  model: string;
}

let server: Server | undefined;

afterEach(
  () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
);

/** Minimal OpenAI-compatible model endpoint: serves one model id, rejects anything else. */
async function startEndpoint(
  servedModel: string,
  clientKey: string,
): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body) as { model: string };
    seen.push({ authorization: req.headers.authorization, model });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${clientKey}`) {
      res.writeHead(401).end(JSON.stringify({ error: { message: "invalid api key" } }));
      return;
    }
    if (model !== servedModel) {
      res.writeHead(404).end(JSON.stringify({ error: { message: `unknown model ${model}` } }));
      return;
    }
    res.end(
      JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        created: 0,
        model,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Hello world" },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, seen };
}

function keyFile(value: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "reviewer-model-")), "model-key");
  writeFileSync(path, `${value}\n`);
  return path;
}

describe("reviewer model route through the compatible model endpoint", () => {
  it("sends the configured model to the model endpoint with the scoped client key", async () => {
    const endpoint = await startEndpoint("gpt-6.1-sol", "client-key-1");
    const model = createEndpointModel({
      baseURL: endpoint.url,
      modelId: "gpt-6.1-sol",
      keyFile: keyFile("client-key-1"),
    });

    const result = await generateText({ model, prompt: "hello world" });

    expect(result.text).toBe("Hello world");
    expect(endpoint.seen).toEqual([{ authorization: "Bearer client-key-1", model: "gpt-6.1-sol" }]);
    expect(`${model.provider}/${model.modelId}`).toBe("model-endpoint.chat/gpt-6.1-sol");
  });

  it("surfaces an unavailable model without trying another model", async () => {
    const endpoint = await startEndpoint("gpt-6.1-sol", "client-key-1");
    const model = createEndpointModel({
      baseURL: endpoint.url,
      modelId: "gpt-unavailable",
      keyFile: keyFile("client-key-1"),
    });

    await expect(generateText({ model, prompt: "hello", maxRetries: 0 })).rejects.toThrow(
      /unknown model/,
    );
    expect(endpoint.seen.map((request) => request.model)).toEqual(["gpt-unavailable"]);
  });

  it("surfaces a rejected client key as an authorization failure", async () => {
    const endpoint = await startEndpoint("gpt-6.1-sol", "client-key-1");
    const model = createEndpointModel({
      baseURL: endpoint.url,
      modelId: "gpt-6.1-sol",
      keyFile: keyFile("stale-key"),
    });

    await expect(generateText({ model, prompt: "hello", maxRetries: 0 })).rejects.toThrow(
      /invalid api key/,
    );
  });

  it("refuses to call the model endpoint when the client key is not provisioned", async () => {
    const endpoint = await startEndpoint("gpt-6.1-sol", "client-key-1");
    const model = createEndpointModel({
      baseURL: endpoint.url,
      modelId: "gpt-6.1-sol",
      keyFile: "/nonexistent/model-key",
    });

    await expect(generateText({ model, prompt: "hello", maxRetries: 0 })).rejects.toThrow(
      /model endpoint key/i,
    );
    expect(endpoint.seen).toEqual([]);
  });
});

describe("model check before a review", () => {
  it("passes when the model endpoint serves the model, with the scoped client key", async () => {
    const endpoint = await startEndpoint("claude-opus-5-5", "client-key-1");
    await checkModel({
      ...CHECKED_AS,
      baseURL: endpoint.url,
      modelId: "claude-opus-5-5",
      keyFile: keyFile("client-key-1"),
    });
    expect(endpoint.seen).toEqual([
      { authorization: "Bearer client-key-1", model: "claude-opus-5-5" },
    ]);
  });

  it("sends no output-token limit, as review requests send none", async () => {
    const bodies: Record<string, unknown>[] = [];
    const url = await answering(200, "{}", bodies);
    await checkModel({
      ...CHECKED_AS,
      baseURL: url,
      modelId: "m",
      keyFile: keyFile("client-key-1"),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("max_tokens");
    expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
  });

  it("refuses as configuration, naming the cause and never the endpoint's raw answer, when the endpoint does not serve the model", async () => {
    const endpoint = await startEndpoint("gpt-6.2-sol", "client-key-1");
    const error = await checkModel({
      ...CHECKED_AS,
      baseURL: endpoint.url,
      modelId: "claude-opus-5-5",
      keyFile: keyFile("client-key-1"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCheckRefused);
    expect(error).toMatchObject({ kind: "config", detail: "unknown model claude-opus-5-5" });
    expect((error as Error).message).toMatch(/answered 404 for claude-opus-5-5/);
    expect((error as Error).message).not.toMatch(/unknown model/);
  });

  it("refuses as auth when the endpoint rejects the client key, so the reviewer halts rather than retrying", async () => {
    const endpoint = await startEndpoint("claude-opus-5-5", "client-key-1");
    const error = await checkModel({
      ...CHECKED_AS,
      baseURL: endpoint.url,
      modelId: "claude-opus-5-5",
      keyFile: keyFile("an-old-key"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCheckRefused);
    expect(error).toMatchObject({ kind: "auth", fix: expect.stringMatching(/model-endpoint/) });
    expect((error as Error).message).toMatch(/answered 401/);
  });

  it("refuses as configuration, without a request, when the client key cannot be read", async () => {
    const endpoint = await startEndpoint("claude-opus-5-5", "client-key-1");
    const error = await checkModel({
      ...CHECKED_AS,
      baseURL: endpoint.url,
      modelId: "claude-opus-5-5",
      keyFile: join(tmpdir(), "no-such-dir", "model-key"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCheckRefused);
    expect(error).toMatchObject({ kind: "config" });
    expect((error as Error).message).toMatch(/Model endpoint key is unreadable \(ENOENT\)/);
    expect(endpoint.seen).toEqual([]);
  });

  it.each([
    [429, /rate or usage limit/],
    [503, /cannot serve it now/],
  ])(
    "counts %i as unavailable, redacting the client key from the endpoint's answer",
    async (status, said) => {
      const url = await answering(
        status,
        JSON.stringify({
          error: { message: "quota gone for key client-key-1 (Bearer client-key-1)" },
        }),
      );
      const error = await checkModel({
        ...CHECKED_AS,
        baseURL: url,
        modelId: "m",
        keyFile: keyFile("client-key-1"),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ModelUnavailable);
      expect((error as Error).message).toMatch(said);
      expect((error as Error).message).not.toMatch(/quota/);
      expect((error as ModelUnavailable).detail).toMatch(/quota gone/);
      expect(JSON.stringify(error)).not.toMatch(/client-key-1/);
      expect((error as ModelUnavailable).detail).not.toMatch(/client-key-1/);
    },
  );

  it("counts an endpoint it cannot reach as unavailable, naming only the connection's code", async () => {
    const url = await answering(200, "{}");
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    const error = await checkModel({
      ...CHECKED_AS,
      baseURL: url,
      modelId: "m",
      keyFile: keyFile("client-key-1"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelUnavailable);
    expect((error as Error).message).toBe("model endpoint unreachable (ECONNREFUSED)");
  });
});

/** An endpoint that answers every request with `status` and `body`, keeping the request bodies. */
async function answering(
  status: number,
  body: string,
  bodies: Record<string, unknown>[] = [],
): Promise<string> {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}
