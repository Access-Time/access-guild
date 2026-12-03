import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BoardRuntime, startBoardRuntime } from "./board-runtime.ts";
import { admitReviewTask, type LocalBoard, startLocalBoard } from "./test-support/local-board.ts";
import { until } from "./test-support/worker-harness.ts";

let board: LocalBoard;
let eve: Server;
let runtime: BoardRuntime | null = null;
let lines: string[] = [];

beforeEach(async () => {
  board = await startLocalBoard();
  // Eve's health answers ready at once, so the runtime goes straight to Board.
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
    BOARD_REVIEW_CHANNEL: "review",
    BOARD_TRUSTED_PRODUCER: board.trustedProducer,
    // The bridge's origin: the runtime derives the gateway (`/api/board-gateway`) from it.
    GITHUB_BRIDGE_URL: new URL(board.settings.gatewayUrl).origin,
    BRIDGE_KEY_FILE: board.settings.keyFile,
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
    expect(logged.join("\n")).not.toContain(board.reviewerToken);
  });

  it("claims nothing and names the fix when the gateway rejects the reviewer access key", async () => {
    board.gateway.config.reviewerAccessKey = "another-reviewer-access-key-0123456789";
    runtime = startBoardRuntime(env());

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.includes("reviewer access key")),
    );
    const refused = logged.find((line) => line.includes("reviewer access key")) ?? "";
    expect(refused).toMatch(/Board gateway rejected the reviewer access key \(401\)/);
    expect(refused).toMatch(/pnpm factory bridge-access/);

    board.gateway.config.reviewerAccessKey = board.reviewerToken;
    const { id } = await admitReviewTask(board.bridge);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await board.bridge.thread(id)).message.task?.epoch).toBe(0);
  });

  it("works as a paired machine with session tokens, never logging its key or a token", async () => {
    await board.pair("laptop");
    runtime = startBoardRuntime({ ...env(), AGENT_KEY_FILE: board.settings.agentKeyFile });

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
    runtime = startBoardRuntime({ ...env(), AGENT_KEY_FILE: board.settings.agentKeyFile });

    const logged = await until(
      async () => lines,
      (seen) => seen.some((line) => line.startsWith("[board-worker] halted:")),
    );
    const halted = logged.find((line) => line.includes("halted:")) ?? "";
    expect(halted).toMatch(/key_revoked/);
    expect(halted).toMatch(/pnpm factory setup/);
    const { id } = await admitReviewTask(board.bridge);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await board.bridge.thread(id)).message.task?.epoch).toBe(0);
  });

  it("refuses to start when the machine is neither paired nor holds the legacy key", () => {
    const empty = join(mkdtempSync(join(tmpdir(), "reviewer-unpaired-")), "empty");
    writeFileSync(empty, "");
    expect(() =>
      startBoardRuntime({ ...env(), BRIDGE_KEY_FILE: empty, AGENT_KEY_FILE: empty }),
    ).toThrow(/not paired.*pnpm factory setup/);
  });

  it("refuses to start without the bridge's URL, naming the setting", () => {
    const { GITHUB_BRIDGE_URL: _, ...rest } = env();
    expect(() => startBoardRuntime(rest)).toThrow(/GITHUB_BRIDGE_URL/);
  });
});
