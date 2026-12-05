import { createHash } from "node:crypto";
import { GATEWAY_ADMIN_SECRET } from "@access-guild/bridge/testing/board-gateway";
import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import type { Board } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentBoard, BRIDGE_PRINCIPAL, startAgentBoard } from "../../testing/agent-board.ts";
import {
  admitBuildTask,
  BUILD_CHANNEL,
  type BuildOutput,
  type BuildRequest,
  type BuildResult,
  type BuildSubject,
  buildTaskType,
  parseCompletion,
  recordingBuild,
} from "../../testing/build-task.ts";
import { until } from "../../testing/worker-harness.ts";
import { type AgentWorkerOptions, startAgentWorker } from "../agent/board-runtime.ts";
import type { RunAttempt } from "./attempt.ts";
import type { BoardWorker } from "./board-worker.ts";

const ROLE_KIND = REVIEW_TASK_KIND;
const WORKER_ACTOR = `${BRIDGE_PRINCIPAL}+reviewer`;

let board: AgentBoard;
let workers: BoardWorker[] = [];

beforeEach(async () => {
  board = await startAgentBoard({ role: "reviewer", channel: BUILD_CHANNEL });
});

afterEach(async () => {
  vi.useRealTimers();
  board.intercept(null);
  for (const worker of workers) await worker.stop();
  workers = [];
  await board.close();
});

function start(
  run: RunAttempt<BuildRequest, BuildOutput>,
  options: Partial<AgentWorkerOptions<BuildRequest, BuildSubject, BuildOutput, BuildResult>> = {},
) {
  const worker = startAgentWorker({
    board: board.agent,
    channel: BUILD_CHANNEL,
    trustedProducer: board.trustedProducer,
    type: buildTaskType(ROLE_KIND),
    run,
    retryDelayMs: 0,
    log: process.env.DEBUG_WORKER ? (line) => console.log(line) : () => {},
    ...options,
  });
  workers.push(worker);
  return worker;
}

const admit = (by: Board = board.bridge, channel = BUILD_CHANNEL) =>
  admitBuildTask(by, { channel, kind: ROLE_KIND });
const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;
const settled = (id: string, state: string) =>
  until(
    () => taskOf(id),
    (task) => task?.state === state,
  );
const lookingAWhile = () => new Promise((resolve) => setTimeout(resolve, 300));

async function expectUntouched(id: string, calls: unknown[]) {
  const task = await taskOf(id);
  expect(task?.state).toBe("ready");
  expect(task?.epoch).toBe(0);
  expect(calls).toHaveLength(0);
}

describe("working tasks through the bridge's Board gateway", () => {
  it("claims a trusted task, works it only under the claim and completes it, all within the gateway's allowlist", async () => {
    const { id, request } = await admit();
    const { analysis, calls } = recordingBuild(board.bridge);
    start(analysis);

    const task = await settled(id, "completed");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.taskAtStart.task?.state).toBe("claimed");
    expect(calls[0]?.taskAtStart.task?.claim?.actor).toBe(WORKER_ACTOR);
    expect(calls[0]?.input.request).toEqual(request);

    const completion = parseCompletion(task?.result);
    const { replies } = await board.bridge.thread(id);
    const reply = replies.find((message) => message.id === completion.artifact.message);
    expect(reply?.by.actor).toBe(WORKER_ACTOR);
    expect(reply?.attachments.map((file) => file.id)).toContain(completion.artifact.attachment);
    const bytes = new Uint8Array(
      await (await board.bridge.download(completion.artifact.attachment)).arrayBuffer(),
    );
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(completion.artifact.sha256);
    expect(JSON.parse(new TextDecoder().decode(bytes)).binding).toEqual({
      taskId: id,
      spec: request.spec,
      version: request.version,
      attemptId: calls[0]?.input.attemptId,
    });

    const routes = new Set(board.gateway.logs.map((entry) => `${entry.route} ${entry.outcome}`));
    for (const route of [
      "POST /tasks/claim",
      "POST /tasks/:id/<claim write>",
      "POST /messages",
      "POST /attachments",
      "GET /messages/:id",
    ]) {
      expect(routes).toContain(`${route} forwarded`);
    }
    const gatewayLogs = board.gateway.logs.filter((entry) => entry.event === "board-gateway");
    expect(gatewayLogs.filter((entry) => entry.outcome !== "forwarded")).toEqual([]);
  });

  it("records the attempt on the task before working, without credentials", async () => {
    const { id, request } = await admit();
    const seen: string[] = [];
    const { analysis, calls } = recordingBuild(board.bridge, async (input) => {
      seen.push(...(await board.bridge.thread(input.taskId)).replies.map((reply) => reply.text));
      return { text: `built ${input.request.spec}` };
    });
    start(analysis);

    await settled(id, "completed");
    const attempt = seen.find((text) => text.includes(calls[0]?.input.attemptId ?? "none"));
    expect(attempt).toContain(`${request.spec}@${request.version}`);

    const { replies, message } = await board.bridge.thread(id);
    const written = [message.task?.result ?? "", ...replies.map((reply) => reply.text)];
    for (const reply of replies) {
      for (const file of reply.attachments) {
        written.push(await (await board.bridge.download(file.id)).text());
      }
    }
    expect(written.join("\n")).not.toContain(board.agentToken);
  });

  it("finds trusted work behind untrusted ready tasks that stay ready", async () => {
    for (let i = 0; i < 120; i++) await admit(board.impostor);
    const { id } = await admit();
    const { analysis } = recordingBuild(board.bridge);
    start(analysis);

    await settled(id, "completed");
  }, 30_000);
});

describe("work the gateway keeps from the worker", () => {
  it("never claims a task from a producer other than the trusted one", async () => {
    const { id } = await admit(board.impostor);
    const { analysis, calls } = recordingBuild(board.bridge);
    const worker = start(analysis, { claimWaitSeconds: 1 });

    await lookingAWhile();
    await expectUntouched(id, calls);
    expect(await worker.consider(id)).toMatchObject({ outcome: "denied" });
    await expectUntouched(id, calls);
  });

  it("ignores the trusted producer's tasks outside the gateway's channel, even referenced directly", async () => {
    const { id } = await admit(board.bridge, `${BUILD_CHANNEL}-elsewhere`);
    const { analysis, calls } = recordingBuild(board.bridge);
    const worker = start(analysis, { claimWaitSeconds: 1 });

    await lookingAWhile();
    await expectUntouched(id, calls);
    expect(await worker.consider(id)).toMatchObject({
      outcome: "skipped",
      reason: expect.stringMatching(/build-elsewhere|forbidden|not found/i),
    });
    await expectUntouched(id, calls);
  });

  it("releases a task the gateway should never answer, forced into claim-and-wait by a fault", async () => {
    const { id } = await admit(board.impostor);
    board.intercept(async ({ method, path, send }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      board.intercept(null);
      return send("POST", `/tasks/${id}/claim`, { lease: 300 });
    });
    const { analysis, calls } = recordingBuild(board.bridge);
    const lines: string[] = [];
    start(analysis, { log: (line) => lines.push(line) });

    const released = await until(
      async () => lines,
      (logged) => logged.some((line) => line.startsWith(`task ${id} released:`)),
    );
    expect(released.find((line) => line.startsWith(`task ${id} released:`))).toMatch(
      /not the trusted producer/,
    );
    const task = await taskOf(id);
    expect(task?.state).toBe("ready");
    expect(task?.epoch).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("the gateway's answers about the worker's session and Board", () => {
  it("halts as a configuration problem when the gateway rejects the session token", async () => {
    board.gateway.config.agentAdminSecret = "another-agent-admin-secret-0123456789";
    const { analysis, calls } = recordingBuild(board.bridge);
    const lines: string[] = [];
    start(analysis, { claimWaitSeconds: 1, log: (line) => lines.push(line) });

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.startsWith("halted:")),
    );
    const halted = logged.find((line) => line.startsWith("halted:")) ?? "";
    expect(halted).toMatch(/Board gateway rejected this machine's session token \(401\)/);
    expect(halted).toContain("Pair this machine again with `pnpm factory setup`.");
    expect(halted).not.toContain("pnpm factory up");
    expect(halted).not.toContain(board.agentToken);

    board.gateway.config.agentAdminSecret = GATEWAY_ADMIN_SECRET;
    const { id } = await admit();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await taskOf(id))?.epoch).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("rides out a gateway outage as a Board outage, then works the task", {
    timeout: 20_000,
  }, async () => {
    let refused = 0;
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      refused += 1;
      board.intercept(null);
      return new Response("bridge unavailable", { status: 503 });
    });
    const { id } = await admit();
    const { analysis, calls } = recordingBuild(board.bridge);
    start(analysis);

    await until(
      () => taskOf(id),
      (task) => task?.state === "completed",
      15_000,
    );
    expect(refused).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("asks again when the gateway answers that its session token expired, instead of halting", {
    timeout: 20_000,
  }, async () => {
    let expired = 0;
    board.intercept(({ method, path }) => {
      if (method !== "POST" || path !== "/tasks/claim") return undefined;
      expired += 1;
      board.intercept(null);
      return Response.json(
        { error: { code: "session_expired", message: "the session token expired" } },
        { status: 401 },
      );
    });
    const { id } = await admit();
    const { analysis, calls } = recordingBuild(board.bridge);
    const lines: string[] = [];
    start(analysis, { log: (line) => lines.push(line) });

    await settled(id, "completed");
    expect(expired).toBe(1);
    expect(calls).toHaveLength(1);
    expect(lines.some((line) => line.startsWith("halted:"))).toBe(false);
  });

  it("asks again after a short outage pause, not the release backoff, when Board could not read a claimed task's history", {
    timeout: 20_000,
  }, async () => {
    const { id } = await admit();
    let refused = 0;
    board.intercept(({ method, path }) => {
      if (method !== "GET" || !path.includes(id)) return undefined;
      refused += 1;
      board.intercept(null);
      return new Response("bridge unavailable", { status: 503 });
    });
    const { analysis, calls } = recordingBuild(board.bridge);
    start(analysis, { releasedBackoffMs: 60_000 });

    await until(
      () => taskOf(id),
      (task) => task?.state === "completed",
      15_000,
    );
    expect(refused).toBe(1);
    expect(calls).toHaveLength(1);
  });
});
