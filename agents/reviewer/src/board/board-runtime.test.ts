import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATEWAY_ADMIN_SECRET } from "@access-guild/bridge/testing/board-gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admitReviewTask, type LocalBoard, startLocalBoard } from "../../testing/local-board.ts";
import { until } from "../../testing/worker-harness.ts";
import { type BoardRuntime, startBoardRuntime } from "./board-runtime.ts";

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
    expect(logged.join("\n")).not.toContain(board.reviewerToken);
  });

  it("claims nothing and names the fix when the gateway rejects the session token", async () => {
    // The gateway checks tokens with another admin secret than the one that issued them.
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
