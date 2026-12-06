import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLifecycle } from "@access-guild/agent-runtime/agent-lifecycle";
import {
  type ScriptedEve,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import {
  type AgentContract,
  type AgentTask,
  agentRuntime,
  agentTaskType,
  defineAgentWorker,
  startAgentWorkerLifecycle,
} from "@access-guild/agent-worker";
import { boardSettings, readMachineKey } from "@access-guild/agent-worker/board-access";
import { type BoardFake, startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import type { ReviewRequest } from "@access-guild/contracts";
import { agentStatus } from "@access-guild/contracts/agent-control";
import { EXPLAIN_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  parseWalkthroughReport,
  WALKTHROUGH_REPORT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { snapshotTools } from "../tools/snapshot-tools.ts";
import { type PullRequestSubject, pullRequestTask } from "./pull-request-task.ts";
import { pullRequestWorkspace } from "./pull-request-workspace.ts";

type Note = { note: string; sessions: string[] };

const contract: AgentContract<PullRequestSubject, Note, WalkthroughReport> = {
  bind: (fields, binding) =>
    parseWalkthroughReport({
      schema: WALKTHROUGH_REPORT_SCHEMA,
      binding,
      walkthrough: { changed: fields.note, works: fields.note },
      externalEvidence: [],
      sessions: fields.sessions,
    }),
  completion: () => ({ kind: "explain" }),
};

const task = {
  ...pullRequestTask,
  kind: EXPLAIN_TASK_KIND,
  names: { worker: "noter", result: "note", worked: "noted" },
  deadline: { setting: "NOTE_DEADLINE_MINUTES", minutes: 7 },
} satisfies AgentTask<ReviewRequest, PullRequestSubject>;

const output = z.object({ note: z.string() }).strict();

const noter = defineAgentWorker({
  role: "explainer",
  task,
  brief: (facts, input) =>
    `Note pull request #${input.request.pullRequest.number}. Prepared facts: ${String(facts)}.`,
  output,
  result: (answer, { sessions }) => ({ note: answer.note, sessions }),
  contract,
});

const reader = defineAgentWorker({
  role: "explainer",
  task,
  workspace: pullRequestWorkspace({ setting: "NOTE_WORKSPACE_DIR", dir: "/var/lib/noter/repos" }),
  brief: (facts) => `Note ${facts.changed.length} changed files.`,
  output,
  result: (answer, { sessions }) => ({ note: answer.note, sessions }),
  contract,
});

let dir: string;
let lifecycle: AgentLifecycle | undefined;
let states: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-worker-"));
  states = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await lifecycle?.stop();
  lifecycle = undefined;
  vi.restoreAllMocks();
});

function start(worker: typeof noter | typeof reader, env: NodeJS.ProcessEnv, fake?: BoardFake) {
  lifecycle = startAgentWorkerLifecycle(worker, env, {
    ...(fake
      ? {
          connect: (settings, role) => fake.client(readMachineKey(settings.machineKeyFile, role)),
        }
      : {}),
    controlDir: dir,
    stateFile: join(dir, "state.json"),
    pollMs: 20,
    log: (line) => states.push(line),
  });
  return lifecycle;
}

const recorded = () => agentStatus.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));

describe("an agent worker definition", () => {
  it("makes the Board task type from its task words and contract, its outcome the task's participle", () => {
    const type = agentTaskType(noter);

    expect(type.kind).toBe("explain");
    expect(type.names).toBe(task.names);
    expect(type.parseRequest).toBe(pullRequestTask.parseRequest);
    const binding = {
      taskId: "812",
      attemptId: "explain-812-e1-a1",
      requestId: "github:1:pr:12:automatic:explain",
      repository: { id: 1, fullName: "acme/web" },
      pullRequest: { number: 12, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
    };
    const result = type.bind({ note: "Looks small.", sessions: ["ses_1"] }, binding);
    expect(result.binding).toEqual(binding);
    expect(type.outcome(result)).toBe("noted");
    expect(() => type.bind({ note: "", sessions: [] }, binding)).toThrow();
  });

  it("takes its execution budget from its deadline setting, with its default minutes", () => {
    const env = { HUB_URL: "https://hub.example.convex.cloud" };

    expect(boardSettings(env, agentRuntime(noter, env))?.deadlineMs).toBe(7 * 60_000);
    expect(
      boardSettings({ ...env, NOTE_DEADLINE_MINUTES: "25" }, agentRuntime(noter, env))?.deadlineMs,
    ).toBe(25 * 60_000);
    expect(agentRuntime(noter, env).role).toBe("explainer");
  });
});

describe("an agent worker's lifecycle", () => {
  it("stays blocked, claiming nothing, when it cannot write its workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "noter-workspace-"));
    chmodSync(workspace, 0o500);

    await start(reader, {
      NOTE_WORKSPACE_DIR: workspace,
      HUB_URL: "https://hub.example.convex.cloud",
    }).settled();

    expect(recorded().state).toBe("blocked");
    expect(recorded().problems[0]).toContain(workspace);
    expect(recorded().problems[0]).toMatch(/cannot write/);
    expect(states).not.toContain("running");
    chmodSync(workspace, 0o700);
  });

  it("sweeps its workspace volume when it starts, and stops sweeping when it stops", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "noter-workspace-"));

    start(reader, { NOTE_WORKSPACE_DIR: workspace });
    await until(
      async () => states,
      (lines) => lines.some((line) => line.startsWith("workspace sweep")),
    );
    await lifecycle?.stop();

    expect(states).toContain(
      "workspace sweep: removed 0 attempt files and 0 snapshot pins, collected 0 repository caches",
    );
  });

  it("checks no workspace when it needs none", async () => {
    await start(noter, {}).settled();

    expect(recorded().state).toBe("off");
    expect(recorded().problems).toEqual([]);
  });

  it("is blocked with the cause when it has a hub but no machine key", async () => {
    await start(noter, {
      HUB_URL: "https://hub.example.convex.cloud",
      MACHINE_KEY_FILE: join(dir, "absent"),
    }).settled();

    expect(recorded().state).toBe("blocked");
    expect(recorded().problems.join(" ")).toMatch(
      /explainer machine key file .*absent is unreadable .*pnpm factory machine-key explainer/,
    );
  });
});

describe("an agent worker on the hub", () => {
  let fake: BoardFake;
  let eve: ScriptedEve;
  let eveRoot: string;

  beforeEach(async () => {
    fake = startBoardFake();
    eveRoot = mkdtempSync(join(tmpdir(), "noter-eve-"));
    eve = await startScriptedEve(snapshotTools(eveRoot), "explainer", () => ({
      result: { note: "Small." },
    }));
  });

  afterEach(async () => {
    await lifecycle?.stop();
    lifecycle = undefined;
    await eve.close();
    fake.close();
  });

  const hubEnv = (machineKey: string): NodeJS.ProcessEnv => {
    const machineKeyFile = join(dir, "machine-key");
    writeFileSync(machineKeyFile, `${machineKey}\n`);
    return {
      PORT: new URL(eve.url).port,
      EVE_KEY_FILE: eve.keyFile,
      HUB_URL: "https://hub.example.convex.cloud",
      MACHINE_KEY_FILE: machineKeyFile,
    };
  };

  it("completes a task without a workspace: no snapshot is prepared, one session answers", async () => {
    start(noter, hubEnv(fake.machineKey("laptop", "explainer")), fake);
    const id = fake.admit("explain");

    await until(
      () => fake.task(id).state,
      (state) => state === "completed" || state === "failed",
      20_000,
    );

    expect(fake.task(id)).toMatchObject({
      state: "completed",
      result: { attempt: `explain-${id}-e1-a1` },
    });
    expect(eve.sessions).toEqual(["ses_1"]);
    expect(eve.messages.map((message) => message.message)).toEqual([
      `Note pull request #${fake.task(id).request.pullRequest.number}. Prepared facts: undefined.`,
    ]);
    expect(existsSync(join(eveRoot, "attempts"))).toBe(false);
  }, 30_000);

  it("is blocked with the reason, never running, when its Board runtime halts", async () => {
    const machineKey = fake.machineKey("laptop", "explainer");
    fake.revoke(machineKey);

    start(noter, hubEnv(machineKey), fake);

    await expect.poll(() => recorded().state).toBe("blocked");
    expect(recorded().problems[0]).toMatch(/key-refused: machine key revoked/);
    expect(recorded().problems[0]).toContain("pnpm factory machine-key explainer");
    expect(states).not.toContain("running");
  });
});
