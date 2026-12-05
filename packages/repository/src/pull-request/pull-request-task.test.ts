import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLifecycle } from "@access-guild/agent-runtime/agent-lifecycle";
import {
  type ScriptedEve,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import {
  type AgentContract,
  agentRuntime,
  agentTaskType,
  defineAgentWorker,
  startAgentWorkerLifecycle,
} from "@access-guild/agent-worker";
import { boardSettings } from "@access-guild/agent-worker/board-access";
import { type AgentBoard, startAgentBoard } from "@access-guild/agent-worker/testing/agent-board";
import { admitPullRequestTask } from "@access-guild/agent-worker/testing/review-request";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import { agentStatus } from "@access-guild/contracts/agent-control";
import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import { reportBinding } from "@access-guild/contracts/report-binding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { snapshotTools } from "../tools/snapshot-tools.ts";
import { type PullRequestSubject, pullRequestTask } from "./pull-request-task.ts";
import { pullRequestWorkspace } from "./pull-request-workspace.ts";

const note = z
  .object({
    binding: reportBinding,
    note: z.string().min(1),
    sessions: z.array(z.string()).max(5),
  })
  .strict();

type Note = z.infer<typeof note>;

const contract: AgentContract<PullRequestSubject, Omit<Note, "binding">, Note> = {
  bind: (fields, binding) => note.parse({ binding, ...fields }),
  parse: (value) => note.parse(value),
  summary: (result) => `Note: ${result.note}`,
  completion: (result, stored) =>
    JSON.stringify({ attemptId: result.binding.attemptId, note: stored }),
};

const task = {
  ...pullRequestTask,
  kind: REVIEW_TASK_KIND,
  names: {
    worker: "noter",
    result: "note",
    subject: "change",
    worked: "noted",
    snapshot: "PR snapshot",
  },
  deadline: { setting: "NOTE_DEADLINE_MINUTES", minutes: 7 },
};

const output = z.object({ note: z.string() }).strict();

const noter = defineAgentWorker({
  role: "reviewer",
  task,
  brief: (facts, input) =>
    `Note pull request #${input.request.pullRequest.number}. Prepared facts: ${String(facts)}.`,
  output,
  result: (answer, { sessions }) => ({ note: answer.note, sessions }),
  contract,
});

const reader = defineAgentWorker({
  role: "reviewer",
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

function start(worker: typeof noter | typeof reader, env: NodeJS.ProcessEnv) {
  lifecycle = startAgentWorkerLifecycle(worker, env, {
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

    expect(type.kind).toBe("review");
    expect(type.names).toBe(task.names);
    expect(type.parseRequest).toBe(pullRequestTask.parseRequest);
    const binding = {
      taskId: "812",
      attemptId: "review-812-e1-a1",
      requestId: "github:1:pr:12:automatic",
      repository: { id: 1, fullName: "acme/web" },
      pullRequest: { number: 12, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
    };
    const result = type.bind({ note: "Looks small.", sessions: ["ses_1"] }, binding);
    expect(type.bindingOf(result)).toEqual(binding);
    expect(type.outcome(result)).toBe("noted");
    expect(() => type.bind({ note: "", sessions: [] }, binding)).toThrow();
  });

  it("takes its execution budget from its deadline setting, with its default minutes", () => {
    const env = {
      BOARD_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: "vercel:project:prj_1:production+bridge",
      BRIDGE_URL: "https://bridge.example",
    };

    expect(boardSettings(env, agentRuntime(noter, env))?.deadlineMs).toBe(7 * 60_000);
    expect(
      boardSettings({ ...env, NOTE_DEADLINE_MINUTES: "25" }, agentRuntime(noter, env))?.deadlineMs,
    ).toBe(25 * 60_000);
    expect(agentRuntime(noter, env).role).toBe("reviewer");
  });
});

describe("an agent worker's lifecycle", () => {
  it("stays blocked, claiming nothing, when it cannot write its workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "noter-workspace-"));
    chmodSync(workspace, 0o500);

    await start(reader, {
      NOTE_WORKSPACE_DIR: workspace,
      BOARD_CHANNEL: "review",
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

  it("is blocked with the cause when its Board settings are incomplete", async () => {
    await start(noter, { BOARD_CHANNEL: "review" }).settled();

    expect(recorded().state).toBe("blocked");
    expect(recorded().problems.join(" ")).toMatch(
      /Board channel is set but BOARD_TRUSTED_PRODUCER .* and BRIDGE_URL .* missing/,
    );
  });
});

describe("an agent worker on Board", () => {
  let board: AgentBoard;
  let eve: ScriptedEve;
  let eveRoot: string;

  beforeEach(async () => {
    board = await startAgentBoard({ role: "reviewer" });
    eveRoot = mkdtempSync(join(tmpdir(), "noter-eve-"));
    eve = await startScriptedEve(snapshotTools(eveRoot), "reviewer", () => ({
      result: { note: "Small." },
    }));
  });

  afterEach(async () => {
    await lifecycle?.stop();
    lifecycle = undefined;
    await eve.close();
    await board.close();
  });

  const boardEnv = (): NodeJS.ProcessEnv => ({
    PORT: new URL(eve.url).port,
    EVE_KEY_FILE: eve.keyFile,
    BOARD_CHANNEL: "review",
    BOARD_TRUSTED_PRODUCER: board.trustedProducer,
    BRIDGE_URL: new URL(board.settings.gatewayUrl).origin,
    AGENT_KEY_FILE: board.settings.agentKeyFile,
  });

  it("completes a task without a workspace: no snapshot is prepared, one session answers", async () => {
    start(noter, boardEnv());
    const { id, request } = await admitPullRequestTask(board.bridge, REVIEW_TASK_KIND);

    const settled = await until(
      async () => (await board.bridge.thread(id)).message.task,
      (state) => state?.state === "completed" || state?.state === "failed",
      20_000,
    );

    expect(settled?.state).toBe("completed");
    expect(JSON.parse(settled?.result ?? "")).toMatchObject({ attemptId: `review-${id}-e1-a1` });
    expect(eve.sessions).toEqual(["ses_1"]);
    expect(eve.messages.map((message) => message.message)).toEqual([
      `Note pull request #${request.pullRequest.number}. Prepared facts: undefined.`,
    ]);
    expect(existsSync(join(eveRoot, "attempts"))).toBe(false);
  }, 30_000);

  it("is blocked with the reason, never running, when its Board runtime halts", async () => {
    await board.pair("laptop");
    await board.revoke("laptop");

    start(noter, boardEnv());

    await expect.poll(() => recorded().state).toBe("blocked");
    expect(recorded().problems[0]).toMatch(/key_revoked/);
    expect(recorded().problems[0]).toContain("Pair this machine again with `pnpm factory setup`.");
    expect(states).not.toContain("running");
  });
});
