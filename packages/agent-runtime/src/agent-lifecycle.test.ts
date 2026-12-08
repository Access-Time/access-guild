import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentStatus } from "@access-guild/contracts/agent-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentLifecycle, type AgentRun, startAgentLifecycle } from "./agent-lifecycle.ts";

let dir: string;
let lifecycle: AgentLifecycle | undefined;
let events: string[];
let logged: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-lifecycle-"));
  events = [];
  logged = [];
});

afterEach(async () => {
  await lifecycle?.stop();
  lifecycle = undefined;
});

const stateFile = () => join(dir, "state.json");
const recorded = () => agentStatus.parse(JSON.parse(readFileSync(stateFile(), "utf8")));
const setIntent = (intent: "running" | "paused", at: string, held = "finish") =>
  writeFileSync(join(dir, "intent.json"), JSON.stringify({ intent, held, at }));

function fakeRun(): AgentRun {
  events.push("start");
  return {
    ready: Promise.resolve(),
    drain: async () => {
      events.push("drain");
    },
    stop: async () => {
      events.push("stop");
    },
  };
}

function laterReadyRun() {
  let becomeReady = () => {};
  const halts: ((reason: string) => void)[] = [];
  const run = (onHalt: (reason: string) => void): AgentRun => {
    halts.push(onHalt);
    events.push("start");
    return {
      ready: new Promise<void>((resolve) => {
        becomeReady = resolve;
      }),
      drain: async () => {
        events.push("drain");
      },
      stop: async () => {
        events.push("stop");
      },
    };
  };
  return { run, ready: () => becomeReady(), halt: (reason: string) => halts.at(-1)?.(reason) };
}

function slowDrainingRun() {
  let finishDrain = () => {};
  const drained = new Promise<void>((resolve) => {
    finishDrain = resolve;
  });
  const run = (): AgentRun => {
    events.push("start");
    return {
      ready: Promise.resolve(),
      drain: async () => {
        events.push("drain");
        await drained;
      },
      stop: async () => {
        events.push("stop");
        finishDrain();
      },
    };
  };
  return { run, finishDrain: () => finishDrain() };
}

function haltingRun() {
  const halts: ((reason: string) => void)[] = [];
  const run = (onHalt: (reason: string) => void): AgentRun => {
    halts.push(onHalt);
    return slowDrainingRun().run();
  };
  return { run, halt: (reason: string) => halts.at(-1)?.(reason) };
}

function failingRun(failure: { drain?: string; stop?: string }) {
  return (): AgentRun => {
    events.push("start");
    return {
      ready: Promise.resolve(),
      drain: async () => {
        events.push("drain");
        if (failure.drain) throw new Error(failure.drain);
      },
      stop: async () => {
        events.push("stop");
        if (failure.stop) throw new Error(failure.stop);
      },
    };
  };
}

async function drainingAfterPause(run: (onHalt: (reason: string) => void) => AgentRun) {
  start([], run, 10);
  await lifecycle?.settled();
  setIntent("paused", "t1");
  await expect.poll(() => recorded().state).toBe("draining");
}

const pollsPass = () => new Promise((resolve) => setTimeout(resolve, 60));

function start(
  checks: (() => string | null | Promise<string | null>)[] = [],
  run: (onHalt: (reason: string) => void) => AgentRun | null = fakeRun,
  pollMs = 60_000,
) {
  lifecycle = startAgentLifecycle({
    checks,
    start: run,
    controlDir: dir,
    stateFile: stateFile(),
    pollMs,
    log: (line) => logged.push(line),
  });
  return lifecycle;
}

describe("agent lifecycle", () => {
  it("runs the checks, then starts work, when no intent was ever written", async () => {
    const running = start([() => null]);
    await running.settled();

    expect(events).toEqual(["start"]);
    expect(recorded()).toMatchObject({ state: "running", problems: [] });
  });

  it("stays blocked with the reasons, starting nothing, when a check fails", async () => {
    const blocked = start([() => "cannot write /var/lib/reviewer/repos", () => null]);
    await blocked.settled();

    expect(events).toEqual([]);
    expect(recorded()).toMatchObject({
      state: "blocked",
      problems: ["cannot write /var/lib/reviewer/repos"],
    });
  });

  it("comes back paused after a restart when the operator paused it, without starting work", async () => {
    setIntent("paused", "t1");
    const paused = start();
    await paused.settled();

    expect(events).toEqual([]);
    expect(recorded()).toMatchObject({ state: "paused", intentAt: "t1" });
  });

  it("drains the work on pause, and checks again before resuming", async () => {
    let checks = 0;
    const counted = () => {
      checks += 1;
      return null;
    };
    start([counted], fakeRun, 10);
    await lifecycle?.settled();

    setIntent("paused", "t1");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(events).toEqual(["start", "drain"]);

    setIntent("running", "t2");
    await expect.poll(() => recorded().state).toBe("running");
    expect(events).toEqual(["start", "drain", "start"]);
    expect(checks).toBe(2);
  });

  it("releases the held task at once on a pause with held=release", async () => {
    start([], fakeRun, 10);
    await lifecycle?.settled();

    setIntent("paused", "t1", "release");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(events).toEqual(["start", "stop"]);
  });

  it("pauses, naming the file, when the intent cannot be read", async () => {
    writeFileSync(join(dir, "intent.json"), "{not json");
    const paused = start();
    await paused.settled();

    expect(events).toEqual([]);
    expect(recorded().state).toBe("paused");
    expect(recorded().problems[0]).toMatch(/intent\.json is not a valid intent/);
  });

  it("reports off when the agent has no work configured", async () => {
    const off = start([], () => null);
    await off.settled();

    expect(recorded().state).toBe("off");
  });

  it("records starting before the first checks finish", async () => {
    let finishCheck = () => {};
    const pendingCheck = new Promise<null>((resolve) => {
      finishCheck = () => resolve(null);
    });
    start([() => pendingCheck]);

    expect(recorded()).toMatchObject({ state: "starting", problems: [] });
    finishCheck();
  });

  it("releases the held task at once on a pause with held=release while draining", async () => {
    const slow = slowDrainingRun();
    await drainingAfterPause(slow.run);

    setIntent("paused", "t2", "release");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(recorded().intentAt).toBe("t2");
    expect(events).toEqual(["start", "drain", "stop"]);
  });

  it("releases the held task on shutdown while draining", async () => {
    const slow = slowDrainingRun();
    await drainingAfterPause(slow.run);

    await lifecycle?.stop();
    lifecycle = undefined;

    expect(events).toEqual(["start", "drain", "stop"]);
    expect(recorded().state).toBe("stopped");
  });

  it("finishes the drain before it resumes, then reports the newest intent", async () => {
    const slow = slowDrainingRun();
    await drainingAfterPause(slow.run);

    setIntent("running", "t2");
    await pollsPass();
    expect(recorded()).toMatchObject({ state: "draining", intentAt: "t1" });
    expect(events).toEqual(["start", "drain"]);

    slow.finishDrain();
    await expect.poll(() => recorded().state).toBe("running");
    expect(recorded().intentAt).toBe("t2");
    expect(events).toEqual(["start", "drain", "start"]);
    expect(logged).toEqual(["starting", "starting", "running", "draining", "starting", "running"]);
  });

  it("pauses once, naming the file and the error, when the intent file cannot be read", async () => {
    mkdirSync(join(dir, "intent.json"));
    start([], fakeRun, 10);
    await lifecycle?.settled();
    await pollsPass();

    expect(events).toEqual([]);
    expect(recorded().state).toBe("paused");
    expect(recorded().problems[0]).toMatch(/intent\.json cannot be read \(EISDIR\)/);
    expect(logged.filter((line) => line.startsWith("paused"))).toHaveLength(1);
  });

  it("stops the work and pauses with the cause when the drain fails", async () => {
    start([], failingRun({ drain: "Board unreachable" }), 10);
    await lifecycle?.settled();

    setIntent("paused", "t1");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(recorded()).toMatchObject({
      intentAt: "t1",
      problems: ["draining the work failed: Board unreachable"],
    });
    expect(events).toEqual(["start", "drain", "stop"]);

    await lifecycle?.stop();
    lifecycle = undefined;
    expect(recorded()).toMatchObject({ state: "stopped", problems: [] });
    expect(events).toEqual(["start", "drain", "stop"]);
  });

  it("pauses with the cause when releasing the held task fails, and stops it again on shutdown", async () => {
    start([], failingRun({ stop: "socket hung up" }), 10);
    await lifecycle?.settled();

    setIntent("paused", "t1", "release");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(recorded()).toMatchObject({
      intentAt: "t1",
      problems: ["stopping the work failed: socket hung up"],
    });

    await lifecycle?.stop();
    lifecycle = undefined;
    expect(events).toEqual(["start", "stop", "stop"]);
    expect(recorded()).toMatchObject({
      state: "stopped",
      problems: ["stopping the work failed: socket hung up"],
    });
  });

  it("records stopped with the cause when the work fails to stop on shutdown", async () => {
    start([], failingRun({ stop: "socket hung up" }));
    await lifecycle?.settled();

    await lifecycle?.stop();
    lifecycle = undefined;

    expect(recorded()).toMatchObject({
      state: "stopped",
      problems: ["stopping the work failed: socket hung up"],
    });
  });

  it("is blocked with the reason when the work halts, and starts fresh work on resume", async () => {
    let checks = 0;
    const counted = () => {
      checks += 1;
      return null;
    };
    const halting = haltingRun();
    start([counted], halting.run, 10);
    await lifecycle?.settled();

    halting.halt("config failure: key_revoked");
    await expect.poll(() => recorded().state).toBe("blocked");
    expect(recorded()).toMatchObject({
      intentAt: "default",
      problems: ["config failure: key_revoked"],
    });
    expect(events).toEqual(["start", "stop"]);

    await pollsPass();
    expect(events).toEqual(["start", "stop"]);

    setIntent("running", "t2");
    await expect.poll(() => recorded().state).toBe("running");
    expect(recorded()).toMatchObject({ intentAt: "t2", problems: [] });
    expect(events).toEqual(["start", "stop", "start"]);
    expect(checks).toBe(2);
  });

  it("ends the drain and pauses with the reason when the work halts while draining", async () => {
    const halting = haltingRun();
    await drainingAfterPause(halting.run);

    halting.halt("the hub refuses the reviewer machine key: revoked machine key (key-refused)");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(recorded()).toMatchObject({
      intentAt: "t1",
      problems: ["the hub refuses the reviewer machine key: revoked machine key (key-refused)"],
    });
    expect(events).toEqual(["start", "drain", "stop"]);
  });

  it("stays starting until the work is ready, then reports running", async () => {
    const later = laterReadyRun();
    start([], later.run, 10);
    await lifecycle?.settled();
    await pollsPass();

    expect(recorded()).toMatchObject({ state: "starting", intentAt: "default" });

    later.ready();
    await expect.poll(() => recorded().state).toBe("running");
    expect(recorded().intentAt).toBe("default");
    expect(logged).toEqual(["starting", "starting", "running"]);
  });

  it("is blocked with the reason, and never running, when the work halts before it is ready", async () => {
    const later = laterReadyRun();
    start([], later.run, 10);
    await lifecycle?.settled();
    expect(recorded().state).toBe("starting");

    later.halt("config failure: key_revoked");
    await expect.poll(() => recorded().state).toBe("blocked");
    expect(recorded().problems).toEqual(["config failure: key_revoked"]);
    expect(events).toEqual(["start", "stop"]);

    later.ready();
    await pollsPass();
    expect(recorded().state).toBe("blocked");
    expect(logged).not.toContain("running");
  });

  it("pauses, and never reports running, when paused before the work is ready", async () => {
    const later = laterReadyRun();
    start([], later.run, 10);
    await lifecycle?.settled();

    setIntent("paused", "t1", "release");
    await expect.poll(() => recorded().state).toBe("paused");
    expect(events).toEqual(["start", "stop"]);

    later.ready();
    await pollsPass();
    expect(recorded()).toMatchObject({ state: "paused", intentAt: "t1" });
    expect(logged).not.toContain("running");
  });

  it("reports running with the newest intent when a resume arrives before the work is ready", async () => {
    const later = laterReadyRun();
    start([], later.run, 10);
    await lifecycle?.settled();

    setIntent("running", "t1");
    await expect.poll(() => recorded().intentAt).toBe("t1");
    expect(recorded().state).toBe("starting");

    later.ready();
    await expect.poll(() => recorded().state).toBe("running");
    expect(recorded().intentAt).toBe("t1");
    expect(events).toEqual(["start"]);
  });

  it("keeps following the intent after the state file cannot be written", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "agent-lifecycle-state-"));
    const halting = haltingRun();
    lifecycle = startAgentLifecycle({
      checks: [],
      start: halting.run,
      controlDir: dir,
      stateFile: join(stateDir, "state.json"),
      pollMs: 10,
      log: (line) => logged.push(line),
    });
    await lifecycle.settled();

    chmodSync(stateDir, 0o500);
    halting.halt("config failure: key_revoked");
    await expect.poll(() => lifecycle?.status().state).toBe("blocked");
    expect(logged.at(-1)).toMatch(/cannot record blocked in .*state\.json/);

    chmodSync(stateDir, 0o700);
    setIntent("running", "t2");
    await expect
      .poll(() => JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")).state)
      .toBe("running");
  });
});
