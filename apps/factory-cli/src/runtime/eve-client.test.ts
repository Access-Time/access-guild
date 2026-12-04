import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { EveClient } from "./eve-client.ts";

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

async function eveStreaming(records: unknown[], keepOpen = true): Promise<string> {
  const started = createServer((request, response) => {
    if (request.url !== "/eve/v1/session/ses_1/stream") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const record of records) response.write(`${JSON.stringify(record)}\n`);
    if (!keepOpen) response.end();
  });
  server = started;
  await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

const fact = (type: string, data: Record<string, unknown>) => ({ facts: [{ type, data }] });

describe("EveClient.readTurn", () => {
  it("collects the models and the reply, and returns when the turn settles on an open stream", async () => {
    const url = await eveStreaming([
      fact("model.started", { modelId: "model-api/gpt-6.2-sol" }),
      fact("content.completed", { kind: "text", phase: "thinking", value: "hmm" }),
      fact("content.completed", { kind: "text", phase: "reply", value: "Hello world" }),
      fact("turn.settled", { outcome: "completed" }),
    ]);

    const turn = await new EveClient(url, "Bearer k").readTurn("ses_1", 5_000);

    expect(turn).toEqual({
      sessionId: "ses_1",
      outcome: "completed",
      reply: "Hello world",
      modelIds: ["model-api/gpt-6.2-sol"],
      failures: [],
    });
  });

  it("reports a failed model call with its code and message", async () => {
    const url = await eveStreaming([
      fact("model.started", { modelId: "model-api/gone" }),
      fact("model.completed", {
        outcome: "failed",
        error: { code: "model_not_found", message: "no route for gone" },
      }),
      fact("turn.settled", { outcome: "failed" }),
    ]);

    const turn = await new EveClient(url, "Bearer k").readTurn("ses_1", 5_000);

    expect(turn.outcome).toBe("failed");
    expect(turn.reply).toBe("");
    expect(turn.failures).toEqual([
      { type: "model.completed", message: "model_not_found: no route for gone" },
    ]);
  });

  it("refuses a stream record that is not an Eve record", async () => {
    const url = await eveStreaming([{ facts: "not a list" }], false);

    await expect(new EveClient(url, "Bearer k").readTurn("ses_1", 5_000)).rejects.toThrow();
  });
});
