import { afterEach, describe, expect, it } from "vitest";
import { type ModelApiDouble, REPLY_TOOL, startModelApiDouble } from "./model-api-double.ts";

const KEY = "model-client-key";
let model: ModelApiDouble | undefined;

afterEach(async () => {
  await model?.close();
  model = undefined;
});

const tools = (...names: string[]) =>
  names.map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }));

async function complete(body: Record<string, unknown>, key = KEY): Promise<Response> {
  if (!model) throw new Error("no model double");
  return fetch(`${model.url}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
}

async function toolCalls(response: Response): Promise<{ name: string; input: unknown }[]> {
  const body = (await response.json()) as {
    choices: { message: { tool_calls?: ToolCall[] }; finish_reason: string }[];
  };
  return (body.choices[0]?.message.tool_calls ?? []).map((call) => ({
    name: call.function.name,
    input: JSON.parse(call.function.arguments),
  }));
}

const script = {
  "acceptance-reviewer": {
    rounds: [
      [{ name: "list_changed_files", input: {} }],
      [
        { name: "read_diff", input: { path: "src/payments.ts" } },
        { name: "read_snapshot_file", input: { path: "CODING_STANDARDS.md", side: "base" } },
      ],
    ],
    reply: { verdict: "FAIL" },
  },
};

describe("the model API double", () => {
  it("answers the agent's model check", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const response = await complete({
      model: "acceptance-reviewer",
      messages: [{ role: "user", content: "Reply with OK." }],
    });
    expect(response.status).toBe(200);
  });

  it("refuses a request without the client key", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const response = await complete(
      { model: "acceptance-reviewer", messages: [{ role: "user", content: "hi" }] },
      "other-key",
    );
    expect(response.status).toBe(401);
  });

  it("refuses a model it has no script for", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const response = await complete({
      model: "gpt-real",
      messages: [{ role: "user", content: "hi" }],
      tools: tools("read_diff", REPLY_TOOL),
    });
    expect(response.status).toBe(404);
  });

  it("calls the scripted tools round by round, then replies with the fixed result", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const offered = tools("list_changed_files", "read_diff", "read_snapshot_file", REPLY_TOOL);
    const turn: Record<string, unknown>[] = [
      { role: "system", content: "You review pull requests." },
      { role: "user", content: "Review PR 12." },
    ];

    const first = await toolCalls(
      await complete({ model: "acceptance-reviewer", messages: turn, tools: offered }),
    );
    expect(first).toEqual([{ name: "list_changed_files", input: {} }]);

    turn.push(
      { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function" }] },
      { role: "tool", tool_call_id: "a", content: "[]" },
    );
    const second = await toolCalls(
      await complete({ model: "acceptance-reviewer", messages: turn, tools: offered }),
    );
    expect(second).toEqual([
      { name: "read_diff", input: { path: "src/payments.ts" } },
      { name: "read_snapshot_file", input: { path: "CODING_STANDARDS.md", side: "base" } },
    ]);

    turn.push(
      { role: "assistant", content: null, tool_calls: [{ id: "b" }, { id: "c" }] },
      { role: "tool", tool_call_id: "b", content: "diff" },
      { role: "tool", tool_call_id: "c", content: "file" },
    );
    const last = await toolCalls(
      await complete({ model: "acceptance-reviewer", messages: turn, tools: offered }),
    );
    expect(last).toEqual([{ name: REPLY_TOOL, input: { verdict: "FAIL" } }]);
  });

  it("streams the same answer as chunks when the client asks for a stream", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const response = await complete({
      model: "acceptance-reviewer",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "Review PR 12." }],
      tools: tools("list_changed_files", REPLY_TOOL),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const events = (await response.text())
      .split("\n\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice("data: ".length));
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events.slice(0, -1).map((event) => JSON.parse(event));
    const calls = chunks.flatMap(
      (chunk: { choices: { delta: { tool_calls?: ToolCall[] } }[] }) =>
        chunk.choices[0]?.delta.tool_calls ?? [],
    );
    expect(calls.map((call: ToolCall) => call.function.name)).toEqual(["list_changed_files"]);
    expect(
      chunks.some(
        (chunk: { choices: { finish_reason?: string }[] }) =>
          chunk.choices[0]?.finish_reason === "tool_calls",
      ),
    ).toBe(true);
    expect(chunks.at(-1).usage.total_tokens).toBeGreaterThan(0);
  });

  it("ends the turn with text after its reply was delivered", async () => {
    model = await startModelApiDouble({ key: KEY, scripts: script });
    const response = await complete({
      model: "acceptance-reviewer",
      messages: [
        { role: "user", content: "Review PR 12." },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "r", type: "function", function: { name: REPLY_TOOL } }],
        },
        { role: "tool", tool_call_id: "r", content: "delivered" },
      ],
      tools: tools("list_changed_files", REPLY_TOOL),
    });
    expect(await toolCalls(response)).toEqual([]);
  });
});
