import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATEWAY_ADMIN_SECRET } from "@access-guild/bridge/testing/board-gateway";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentBoard, startAgentBoard } from "../../testing/agent-board.ts";
import { admitPullRequestTask } from "../../testing/review-request.ts";
import { until } from "../../testing/worker-harness.ts";
import type { TaskType } from "../board/task-type.ts";
import {
  type BoardRuntime,
  type BoardRuntimeOptions,
  startBoardRuntime as startRuntime,
} from "./board-runtime.ts";

const refusedResult = () => {
  throw new Error("no result is made in these tests");
};

const reviewType: TaskType<ReviewRequest, { taskId: string }, never, never> = {
  kind: "review",
  names: {
    worker: "reviewer",
    result: "report",
    subject: "change",
    worked: "reviewed",
    snapshot: "PR snapshot",
  },
  parseRequest: parseReviewTaskText,
  subject: (taskId) => ({ taskId }),
  describe: ({ taskId }) => taskId,
  snapshot: () => null,
  bind: refusedResult,
  parseResult: refusedResult,
  bindingOf: refusedResult,
  summary: refusedResult,
  outcome: refusedResult,
  completion: refusedResult,
};

const REVIEWER: BoardRuntimeOptions<ReviewRequest, { taskId: string }, never, never> = {
  role: "reviewer",
  deadline: { setting: "REVIEW_DEADLINE_MINUTES", defaultMinutes: 20 },
  type: reviewType,
  analysis: () => async () => refusedResult(),
};

const startBoardRuntime = (env: NodeJS.ProcessEnv, onHalt?: (reason: string) => void) =>
  startRuntime(env, REVIEWER, onHalt);

const admitReviewTask = (producer: AgentBoard["bridge"]) =>
  admitPullRequestTask(producer, "review");

let board: AgentBoard;
let eve: Server;
let runtime: BoardRuntime | null = null;
let lines: string[] = [];

beforeEach(async () => {
  board = await startAgentBoard({ role: "reviewer" });
  eve = createServer((_req, res) => res.end(JSON.stringify({ status: "ready" })));
  await new Promise<void>((resolve) => eve.listen(0, "127.0.0.1", resolve));
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(String(line));
  });
});

afterEach(async () => {
  await runtime?.stop();
  runtime = null;
  vi.restoreAllMocks();
  eve.closeAllConnections();
  await new Promise((resolve) => eve.close(resolve));
  await board.close();
});

function env(): NodeJS.ProcessEnv {
  return {
    PORT: String((eve.address() as AddressInfo).port),
    BOARD_CHANNEL: "review",
    BOARD_TRUSTED_PRODUCER: board.trustedProducer,
    BRIDGE_URL: new URL(board.settings.gatewayUrl).origin,
    AGENT_KEY_FILE: board.settings.agentKeyFile,
  };
}

describe("the reviewer's Board runtime", () => {
  it("logs the actor the Board gateway gives it at startup", async () => {
    runtime = startBoardRuntime(env());

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.includes("Board identity")),
    );
    const identity = logged.find((line) => line.includes("Board identity")) ?? "";
    expect(identity).toContain(`${board.trustedProducer.split("+")[0]}+reviewer`);
    expect(identity).toContain(board.trustedProducer);
    expect(logged.join("\n")).not.toContain(board.agentToken);
  });

  it("claims nothing and names the fix when the gateway rejects the session token", async () => {
    board.gateway.config.agentAdminSecret = "another-agent-admin-secret-0123456789";
    const halts: string[] = [];
    runtime = startBoardRuntime(env(), (reason) => halts.push(reason));

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.includes("halted:")),
    );
    const refused = logged.find((line) => line.includes("halted:")) ?? "";
    expect(refused).toMatch(/Board gateway rejected this machine's session token \(401/);
    expect(refused).toContain("Pair this machine again with `pnpm factory setup`.");
    expect(refused).not.toContain("pnpm factory up");
    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatch(
      /^config failure: Board gateway rejected this machine's session token \(401 [^)]*\)\. Pair this machine again with `pnpm factory setup`\.$/,
    );

    board.gateway.config.agentAdminSecret = GATEWAY_ADMIN_SECRET;
    const { id } = await admitReviewTask(board.bridge);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await board.bridge.thread(id)).message.task?.epoch).toBe(0);
  });

  it("works as a paired machine with session tokens, never logging its key or a token", async () => {
    await board.pair("laptop");
    runtime = startBoardRuntime(env());

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.includes("Board identity")),
    );
    const identity = logged.find((line) => line.includes("Board identity")) ?? "";
    expect(identity).toContain("(paired machine laptop)");
    expect(board.gateway.logs.some((entry) => entry.agent === "laptop")).toBe(true);
    const output = logged.join("\n");
    expect(output).not.toContain(readFileSync(board.settings.agentKeyFile, "utf8").split("\n")[1]);
    expect(output).not.toMatch(/eyJ/);
  });

  it("claims nothing and says to pair again when the bridge revoked this machine", async () => {
    await board.pair("laptop");
    await board.revoke("laptop");
    const halts: string[] = [];
    runtime = startBoardRuntime(env(), (reason) => halts.push(reason));

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.startsWith("[board-worker] halted:")),
    );
    const halted = logged.find((line) => line.includes("halted:")) ?? "";
    expect(halted).toMatch(/key_revoked/);
    expect(halted).toContain("Pair this machine again with `pnpm factory setup`.");
    expect(halted).not.toContain("pnpm factory up");
    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatch(
      /^config failure: .*key_revoked.*\. Pair this machine again with `pnpm factory setup`\.$/,
    );
    const { id } = await admitReviewTask(board.bridge);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await board.bridge.thread(id)).message.task?.epoch).toBe(0);
  });

  it("refuses to start when the machine is not paired", () => {
    const empty = join(mkdtempSync(join(tmpdir(), "reviewer-unpaired-")), "empty");
    writeFileSync(empty, "");
    expect(() => startBoardRuntime({ ...env(), AGENT_KEY_FILE: empty })).toThrow(
      /not paired.*pnpm factory setup/,
    );
  });

  it("refuses to start without the bridge's URL, naming the setting", () => {
    const { BRIDGE_URL: _, ...rest } = env();
    expect(() => startBoardRuntime(rest)).toThrow(/BRIDGE_URL/);
  });
});

describe("the explainer's Board runtime", () => {
  it("asks for an explainer session and works as the explainer's actor", async () => {
    await board.close();
    board = await startAgentBoard({ role: "explainer" });
    runtime = startRuntime(env(), {
      role: "explainer",
      deadline: { setting: "EXPLAIN_DEADLINE_MINUTES", defaultMinutes: 10 },
      type: { ...reviewType, kind: "explain" },
      analysis: () => async () => refusedResult(),
    });

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.includes("Board identity")),
    );
    const identity = logged.find((line) => line.includes("Board identity")) ?? "";
    expect(identity).toContain(`${board.trustedProducer.split("+")[0]}+explainer`);
    expect(identity).toContain("(paired machine explainer-machine)");
  });
});
