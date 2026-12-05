import { describe, expect, it } from "vitest";
import { agentStatusOf } from "../../testing/fake-docker.ts";
import { agentOf } from "../machine/agents.ts";
import type { ControlOutcome } from "./agent-control.ts";
import { controlReport, controlSucceeded, lifecycleReport, startReport } from "./agent-report.ts";

const agent = agentOf("reviewer");

describe("pause and resume outcomes", () => {
  it("pass only when every agent reached the intent or applies it at start", () => {
    const passing: ControlOutcome[] = [
      { agent, kind: "applies-at-start" },
      { agent, kind: "reached", status: agentStatusOf("paused") },
    ];
    expect(controlSucceeded(passing)).toBe(true);

    const failing: ControlOutcome[] = [
      { agent, kind: "no-lifecycle" },
      { agent, kind: "blocked", status: agentStatusOf("blocked") },
      { agent, kind: "stopped-while-waiting", last: undefined },
      { agent, kind: "timed-out", last: { kind: "stopped" }, waitedMs: 1_000 },
    ];
    for (const outcome of failing) expect(controlSucceeded([...passing, outcome])).toBe(false);
  });

  it("names the problems of a pause that left the work unfinished", () => {
    const clean: ControlOutcome = { agent, kind: "reached", status: agentStatusOf("paused") };
    const troubled: ControlOutcome = {
      agent,
      kind: "reached",
      status: agentStatusOf("paused", "", ["draining the work failed", "stopping the work failed"]),
    };

    expect(controlReport(clean, "pause")).toBe("reviewer paused.");
    expect(controlReport(troubled, "pause")).toBe(
      "reviewer paused, with problems: draining the work failed; stopping the work failed.",
    );
  });

  it("gives one instruction for a blocked agent: the agent's own when it names one", () => {
    const pairAgain = agentStatusOf("blocked", "", [
      "config failure: key_revoked. Pair this machine again with `pnpm factory setup`.",
    ]);
    const bare = agentStatusOf("blocked", "", ["workspace not writable"]);

    const refused = controlReport({ agent, kind: "blocked", status: pairAgain }, "resume");
    expect(refused).toBe(
      "reviewer is blocked: config failure: key_revoked. Pair this machine again with `pnpm factory setup`. It claims no work.",
    );
    expect(startReport({ agent, kind: "blocked", status: bare })).toBe(
      "The reviewer started but is blocked: workspace not writable. Fix it, then run `pnpm factory resume --agent reviewer`.",
    );
  });

  it("names an unreadable lifecycle state honestly, never as an image without one", () => {
    const unknown = { kind: "unknown", reason: "container is restarting" } as const;
    const outcome: ControlOutcome = { agent, kind: "timed-out", last: unknown, waitedMs: 60_000 };

    for (const line of [controlReport(outcome, "pause"), lifecycleReport(unknown)]) {
      expect(line).toContain("container is restarting");
      expect(line).not.toMatch(/no lifecycle state|still claims work/);
    }
  });
});
