import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentIntent, agentIntent } from "@access-guild/contracts/agent-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentStatusOf, type FakeService, fakeDocker } from "../../testing/fake-docker.ts";
import { type Agent, agentOf } from "../machine/agents.ts";
import { intentFile } from "../machine/control.ts";
import { pauseAgents, resumeAgents } from "./agent-control.ts";

const REVIEWER = agentOf("reviewer");
const SECOND: Agent = { ...REVIEWER, service: "second", controlDir: "second/control" };
const FAST = { timeoutMs: 2_000, pollMs: 5 };
const PATIENT = { timeoutMs: 60_000, pollMs: 5 };

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "factory-control-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

function intentOf(agent: Agent): AgentIntent {
  return agentIntent.parse(JSON.parse(readFileSync(intentFile(stateDir, agent), "utf8")));
}

function obeying(agent: Agent): FakeService {
  return {
    kind: "reporting",
    status: () => {
      const intent = intentOf(agent);
      return agentStatusOf(intent.intent === "paused" ? "paused" : "running", intent.at);
    },
  };
}

function after(reads: number, first: FakeService, then: FakeService) {
  return (done: number): FakeService => (done <= reads ? first : then);
}

describe("pauseAgents", () => {
  it("writes every agent's intent before it waits for any of them", async () => {
    const seenAtFirstRead: string[] = [];
    const { docker } = fakeDocker({
      reviewer: {
        kind: "reporting",
        status: () => {
          if (seenAtFirstRead.length === 0) seenAtFirstRead.push(intentOf(SECOND).intent);
          return agentStatusOf("paused", intentOf(REVIEWER).at);
        },
      },
      second: obeying(SECOND),
    });

    const outcomes = await pauseAgents(docker, stateDir, [REVIEWER, SECOND], {
      release: false,
      ...FAST,
    });

    expect(seenAtFirstRead).toEqual(["paused"]);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["reached", "reached"]);
  });

  it("asks for the held task to be released with --now, and finished otherwise", async () => {
    const { docker } = fakeDocker({ reviewer: obeying(REVIEWER) });

    await pauseAgents(docker, stateDir, [REVIEWER], { release: true, ...FAST });
    expect(intentOf(REVIEWER).held).toBe("release");

    await pauseAgents(docker, stateDir, [REVIEWER], { release: false, ...FAST });
    expect(intentOf(REVIEWER).held).toBe("finish");
  });

  it("waits until the agent reports this pause, not an earlier one", async () => {
    let reads = 0;
    const { docker } = fakeDocker({
      reviewer: {
        kind: "reporting",
        status: () => {
          reads += 1;
          const at = reads < 3 ? "an earlier pause" : intentOf(REVIEWER).at;
          return agentStatusOf("paused", at);
        },
      },
    });

    const [outcome] = await pauseAgents(docker, stateDir, [REVIEWER], { release: false, ...FAST });

    expect(reads).toBeGreaterThanOrEqual(3);
    expect(outcome).toMatchObject({ kind: "reached", status: { state: "paused" } });
  });

  it("tells a stopped agent from a running one that reports no lifecycle state", async () => {
    const { docker } = fakeDocker({
      reviewer: { kind: "stopped" },
      second: { kind: "no-state-file" },
    });

    const outcomes = await pauseAgents(docker, stateDir, [REVIEWER, SECOND], {
      release: false,
      ...FAST,
    });

    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["applies-at-start", "no-lifecycle"]);
    expect(intentOf(REVIEWER).intent).toBe("paused");
  });

  it("stops waiting when the container stops, and keeps the last state it saw", async () => {
    const { docker } = fakeDocker({
      reviewer: after(
        3,
        { kind: "reporting", status: () => agentStatusOf("draining", intentOf(REVIEWER).at) },
        { kind: "stopped" },
      ),
    });

    const [outcome] = await pauseAgents(docker, stateDir, [REVIEWER], {
      release: false,
      ...PATIENT,
    });

    expect(outcome).toMatchObject({
      kind: "stopped-while-waiting",
      last: { state: "draining" },
    });
  });

  it("reports a timeout with the last state seen, and still reports every other agent", async () => {
    const { docker } = fakeDocker({
      reviewer: { kind: "reporting", status: () => agentStatusOf("draining", "x") },
      second: obeying(SECOND),
    });

    const outcomes = await pauseAgents(docker, stateDir, [REVIEWER, SECOND], {
      release: false,
      timeoutMs: 30,
      pollMs: 5,
    });

    expect(outcomes).toMatchObject([
      {
        kind: "timed-out",
        waitedMs: 30,
        last: { kind: "reporting", status: { state: "draining" } },
      },
      { kind: "reached", status: { state: "paused" } },
    ]);
  });

  it("keeps waiting through a restarting container instead of calling it lifecycle-less", async () => {
    const { docker } = fakeDocker({
      reviewer: after(3, { kind: "restarting" }, obeying(REVIEWER)),
    });

    const [outcome] = await pauseAgents(docker, stateDir, [REVIEWER], { release: false, ...FAST });

    expect(outcome).toMatchObject({ kind: "reached", status: { state: "paused" } });
  });

  it("reports an unreadable lifecycle state as unknown, with docker's reason", async () => {
    const { docker } = fakeDocker({ reviewer: { kind: "restarting" } });

    const [outcome] = await pauseAgents(docker, stateDir, [REVIEWER], {
      release: false,
      timeoutMs: 30,
      pollMs: 5,
    });

    expect(outcome).toMatchObject({
      kind: "timed-out",
      last: { kind: "unknown", reason: expect.stringMatching(/is restarting/) },
    });
  });

  it("gives a container that just started time to write its first lifecycle state", async () => {
    const { docker } = fakeDocker({
      reviewer: after(
        3,
        { kind: "no-state-file", startedAt: new Date().toISOString() },
        obeying(REVIEWER),
      ),
    });

    const [outcome] = await pauseAgents(docker, stateDir, [REVIEWER], { release: false, ...FAST });

    expect(outcome).toMatchObject({ kind: "reached", status: { state: "paused" } });
  });
});

describe("resumeAgents", () => {
  it("reports a blocked startup check with its problems", async () => {
    const { docker } = fakeDocker({
      reviewer: {
        kind: "reporting",
        status: () => agentStatusOf("blocked", intentOf(REVIEWER).at, ["workspace not writable"]),
      },
    });

    const [outcome] = await resumeAgents(docker, stateDir, [REVIEWER], FAST);

    expect(intentOf(REVIEWER).intent).toBe("running");
    expect(outcome).toMatchObject({
      kind: "blocked",
      status: { state: "blocked", problems: ["workspace not writable"] },
    });
  });

  it("returns at once while the agent still finishes its held task", async () => {
    const { docker } = fakeDocker({
      reviewer: { kind: "reporting", status: () => agentStatusOf("draining", "the pause") },
    });

    const [outcome] = await resumeAgents(docker, stateDir, [REVIEWER], FAST);

    expect(outcome).toMatchObject({ kind: "reached", status: { state: "draining" } });
  });

  it("does not take a starting agent as resumed", async () => {
    let reads = 0;
    const { docker } = fakeDocker({
      reviewer: {
        kind: "reporting",
        status: () => {
          reads += 1;
          return agentStatusOf(reads < 3 ? "starting" : "running", intentOf(REVIEWER).at);
        },
      },
    });

    const [outcome] = await resumeAgents(docker, stateDir, [REVIEWER], FAST);

    expect(outcome).toMatchObject({ kind: "reached", status: { state: "running" } });
  });
});
