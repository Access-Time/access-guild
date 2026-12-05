import { afterEach, describe, expect, it } from "vitest";
import { type ScriptedEve, startScriptedEve } from "../testing/scripted-eve.ts";
import { eveSessions } from "./eve-session.ts";

let eve: ScriptedEve | undefined;

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

describe("Eve sessions", () => {
  it("keeps reading a turn whose event stream ended before it settled", async () => {
    eve = await startScriptedEve({}, "reviewer", () => ({ result: { verdict: "FAIL" } }), {
      droppedStreams: 2,
    });
    const sessions = eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" });

    const turn = await sessions.start(
      "Review the change.",
      "review-812-e1-a1",
      AbortSignal.timeout(30_000),
    );

    expect(turn).toMatchObject({
      sessionId: "ses_1",
      outcome: "completed",
      result: { verdict: "FAIL" },
    });
    expect(eve.sessions).toEqual(["ses_1"]);
    expect(
      eve.requests.filter((request) => request.startsWith("GET /eve/v1/session/ses_1/stream")),
    ).toHaveLength(3);
  });
});
