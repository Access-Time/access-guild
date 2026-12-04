import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLifecycle } from "@access-guild/agent-runtime/agent-lifecycle";
import { agentStatus } from "@access-guild/contracts/agent-control";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LocalBoard, startLocalBoard } from "../testing/local-board.ts";
import { startReviewerLifecycle } from "./reviewer-lifecycle.ts";

let dir: string;
let lifecycle: AgentLifecycle | undefined;
let states: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reviewer-lifecycle-"));
  states = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await lifecycle?.stop();
  lifecycle = undefined;
  vi.restoreAllMocks();
});

function start(workspace: string, env: NodeJS.ProcessEnv = {}) {
  lifecycle = startReviewerLifecycle(
    { REVIEW_WORKSPACE_DIR: workspace, ...env },
    {
      controlDir: dir,
      stateFile: join(dir, "state.json"),
      pollMs: 20,
      log: (line) => states.push(line),
    },
  );
  return lifecycle;
}

const recorded = () => agentStatus.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));

describe("the reviewer's lifecycle", () => {
  it("stays blocked, claiming nothing, when it cannot write its repository workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "reviewer-workspace-"));
    chmodSync(workspace, 0o500);

    await start(workspace, { BOARD_REVIEW_CHANNEL: "review" }).settled();

    expect(recorded().state).toBe("blocked");
    expect(recorded().problems[0]).toMatch(/cannot write .*reviewer-workspace-/);
    chmodSync(workspace, 0o700);
  });

  it("is blocked with the cause when its Board settings are incomplete", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "reviewer-workspace-"));

    await start(workspace, { BOARD_REVIEW_CHANNEL: "review" }).settled();

    expect(recorded().state).toBe("blocked");
    expect(recorded().problems.join(" ")).toMatch(/BOARD_TRUSTED_PRODUCER|BRIDGE_URL/);
  });

  it("is off when no review channel is configured", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "reviewer-workspace-"));

    await start(workspace).settled();

    expect(recorded().state).toBe("off");
  });

  it("starts paused when the operator paused it before the restart", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "reviewer-workspace-"));
    writeFileSync(
      join(dir, "intent.json"),
      JSON.stringify({ intent: "paused", held: "finish", at: "before-update" }),
    );

    await start(workspace, { BOARD_REVIEW_CHANNEL: "review" }).settled();

    expect(recorded()).toMatchObject({ state: "paused", intentAt: "before-update" });
  });
});

describe("the reviewer's lifecycle with its Board runtime", () => {
  let board: LocalBoard;
  let eve: Server;

  beforeEach(async () => {
    board = await startLocalBoard();
    eve = createServer((_req, res) => res.end(JSON.stringify({ status: "ready" })));
    await new Promise<void>((resolve) => eve.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await lifecycle?.stop();
    lifecycle = undefined;
    eve.closeAllConnections();
    await new Promise((resolve) => eve.close(resolve));
    await board.close();
  });

  const boardEnv = (): NodeJS.ProcessEnv => ({
    PORT: String((eve.address() as AddressInfo).port),
    BOARD_REVIEW_CHANNEL: "review",
    BOARD_TRUSTED_PRODUCER: board.trustedProducer,
    BRIDGE_URL: new URL(board.settings.gatewayUrl).origin,
    AGENT_KEY_FILE: board.settings.agentKeyFile,
  });

  it("reports running only after the Board gateway confirms who the reviewer is", async () => {
    let confirmIdentity = () => {};
    const identityHeld = new Promise<void>((resolve) => {
      confirmIdentity = resolve;
    });
    let identityAsked = false;
    board.intercept(async ({ method, path }) => {
      if (method !== "GET" || path !== "/me") return undefined;
      identityAsked = true;
      await identityHeld;
      return undefined;
    });

    start(mkdtempSync(join(tmpdir(), "reviewer-workspace-")), boardEnv());

    await expect.poll(() => identityAsked).toBe(true);
    expect(recorded().state).toBe("starting");

    confirmIdentity();
    await expect.poll(() => recorded().state).toBe("running");
  });

  it("is blocked with the reason, never running, when its Board runtime halts", async () => {
    await board.pair("laptop");
    await board.revoke("laptop");

    start(mkdtempSync(join(tmpdir(), "reviewer-workspace-")), boardEnv());

    await expect.poll(() => recorded().state).toBe("blocked");
    expect(recorded().problems[0]).toMatch(/key_revoked/);
    expect(recorded().problems[0]).toContain("Pair this machine again with `pnpm factory setup`.");
    expect(states).not.toContain("running");
  });
});
