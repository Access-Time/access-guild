import { describe, expect, it } from "vitest";
import { agentIntent, agentStatus } from "./agent-control.ts";

describe("agent control", () => {
  it("reads a status that a newer agent wrote with fields this version does not know", () => {
    const written = {
      state: "running",
      since: "2026-12-04T10:00:00.000Z",
      intentAt: "t1",
      problems: [],
      model: "anthropic/claude",
    };

    expect(agentStatus.safeParse(written).success).toBe(true);
  });

  it("refuses an intent with fields this version does not know", () => {
    const written = { intent: "running", held: "finish", at: "t1", until: "tomorrow" };

    expect(agentIntent.safeParse(written).success).toBe(false);
  });
});
