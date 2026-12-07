import { afterEach, describe, expect, it } from "vitest";
import {
  EVE_KEY,
  type EveDouble,
  type EveDoubleOptions,
  startEveDouble,
} from "../../testing/eve-double.ts";
import { agentStatusOf, fakeDocker } from "../../testing/fake-docker.ts";
import { agentOf } from "../machine/agents.ts";
import { eveBecomesReady, eveHealth, eveTurn } from "./agent-eve.ts";

const REVIEWER = agentOf("reviewer");
const running = {
  reviewer: { kind: "reporting" as const, status: () => agentStatusOf("running") },
};
const fact = (type: string, data: Record<string, unknown>) => ({ facts: [{ type, data }] });

let eve: EveDouble | undefined;

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

async function agentWith(options: EveDoubleOptions) {
  eve = await startEveDouble(options);
  const { docker, events } = fakeDocker(running, eve.inAgent);
  return { docker, events, eve };
}

describe("eveHealth", () => {
  it("asks the agent's Eve server from inside its container, through docker compose exec", async () => {
    const { docker, events } = await agentWith({ health: "ready" });

    expect(eveHealth(docker, REVIEWER)).toBe("ready");
    expect(events).toEqual(["exec reviewer node --input-type=module -"]);
  });

  it("answers nothing for a stopped agent", () => {
    const { docker } = fakeDocker({});

    expect(eveHealth(docker, REVIEWER)).toBeUndefined();
  });

  it("waits only for ready, not for another status", async () => {
    const { docker } = await agentWith({ health: "starting" });

    expect(await eveBecomesReady(docker, REVIEWER, 0)).toBe(false);
  });
});

describe("eveTurn", () => {
  it("authenticates with the agent's own Eve key, and returns the models and the reply once the turn settles on an open stream", async () => {
    const { docker, eve } = await agentWith({
      session: {
        keepOpen: true,
        records: [
          fact("model.started", { modelId: "model-api/gpt-6.2-sol" }),
          fact("content.completed", { kind: "text", phase: "thinking", value: "hmm" }),
          fact("content.completed", { kind: "text", phase: "reply", value: "Hello world" }),
          fact("turn.settled", { outcome: "completed" }),
        ],
      },
    });

    expect(eveTurn(docker, REVIEWER, "hello world", 5_000)).toEqual({
      sessionId: "ses_1",
      outcome: "completed",
      reply: "Hello world",
      modelIds: ["model-api/gpt-6.2-sol"],
      failures: [],
    });
    expect((await eve.seen()).authorizations).toEqual([`Bearer ${EVE_KEY}`]);
  });

  it("reports a failed model call with its code and message", async () => {
    const { docker } = await agentWith({
      session: {
        records: [
          fact("model.started", { modelId: "model-api/gone" }),
          fact("model.completed", {
            outcome: "failed",
            error: { code: "model_not_found", message: "no route for gone" },
          }),
          fact("turn.settled", { outcome: "failed" }),
        ],
      },
    });

    const turn = eveTurn(docker, REVIEWER, "hello world", 5_000);

    expect(turn.outcome).toBe("failed");
    expect(turn.reply).toBe("");
    expect(turn.failures).toEqual([
      { type: "model.completed", message: "model_not_found: no route for gone" },
    ]);
  });

  it("names the HTTP status of a refused session", async () => {
    const { docker } = await agentWith({ session: { status: 401 } });

    expect(() => eveTurn(docker, REVIEWER, "hello world", 5_000)).toThrow(
      "Session creation failed: HTTP 401",
    );
  });

  it("refuses a stream record that is not an Eve record", async () => {
    const { docker } = await agentWith({ session: { records: [{ facts: "not a list" }] } });

    expect(() => eveTurn(docker, REVIEWER, "hello world", 5_000)).toThrow();
  });
});
