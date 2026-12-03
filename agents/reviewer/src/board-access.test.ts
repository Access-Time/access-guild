import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boardSettings, reviewerBoard } from "./board-access.ts";

const BRIDGE_PRODUCER = "vercel:project:prj_bridge:production+github-bridge";
const complete = {
  BOARD_REVIEW_CHANNEL: "review",
  BOARD_TRUSTED_PRODUCER: BRIDGE_PRODUCER,
  GITHUB_BRIDGE_URL: "https://bridge.example.com/api/github/repository-access",
};

describe("Board settings of the reviewer", () => {
  it("leaves the worker off when no review channel is configured", () => {
    expect(boardSettings({})).toBeNull();
  });

  it("reaches Board through the bridge's gateway with the machine's agent key or the legacy key, and no Board token", () => {
    expect(
      boardSettings({
        ...complete,
        AGENT_KEY_FILE: "/run/secrets/agent",
        BRIDGE_KEY_FILE: "/run/secrets/x",
        // Settings the gateway now fixes, and the old token file, are not read.
        BOARD_TEAM: "access-time",
        BOARD_NAME: "factory",
        BOARD_TOKEN_FILE: "/run/secrets/reviewer_board_token",
      }),
    ).toEqual({
      channel: "review",
      trustedProducer: BRIDGE_PRODUCER,
      gatewayUrl: "https://bridge.example.com/api/board-gateway",
      agentKeyFile: "/run/secrets/agent",
      keyFile: "/run/secrets/x",
      deadlineMs: 20 * 60_000,
    });
  });

  it("derives the gateway from the bridge origin alone too", () => {
    const settings = boardSettings({
      ...complete,
      GITHUB_BRIDGE_URL: "https://bridge.example.com",
    });
    expect(settings?.gatewayUrl).toBe("https://bridge.example.com/api/board-gateway");
    expect(settings?.keyFile).toBe("/run/secrets/reviewer_bridge_key");
    expect(settings?.agentKeyFile).toBe("/run/secrets/reviewer_agent_key");
  });

  it("takes the active-review deadline in whole minutes from REVIEW_DEADLINE_MINUTES", () => {
    const settings = boardSettings({ ...complete, REVIEW_DEADLINE_MINUTES: "45" });
    expect(settings?.deadlineMs).toBe(45 * 60_000);
  });

  it("refuses an unusable review deadline rather than running unbounded", () => {
    for (const value of ["0", "-5", "ten", "1.5"]) {
      expect(() => boardSettings({ ...complete, REVIEW_DEADLINE_MINUTES: value })).toThrow(
        /REVIEW_DEADLINE_MINUTES/,
      );
    }
  });

  it("refuses a partial configuration, naming what is missing and the command that sets it", () => {
    expect(() => boardSettings({ BOARD_REVIEW_CHANNEL: "review" })).toThrow(
      /BOARD_TRUSTED_PRODUCER \(run `pnpm factory board-setup`\) and GITHUB_BRIDGE_URL \(run `pnpm factory bridge-access`\)/,
    );
  });

  it("refuses a bare principal as the trusted producer: the reviewer's own writes share it", () => {
    expect(() =>
      boardSettings({
        ...complete,
        BOARD_TRUSTED_PRODUCER: "vercel:project:prj_bridge:production",
      }),
    ).toThrow(
      "BOARD_TRUSTED_PRODUCER names a principal (vercel:project:prj_bridge:production); name the bridge producer actor vercel:project:prj_bridge:production+github-bridge instead: the reviewer's own writes share that principal.",
    );
  });

  it("refuses the reviewer's own actor and a handle as the trusted producer", () => {
    expect(() =>
      boardSettings({
        ...complete,
        BOARD_TRUSTED_PRODUCER: "vercel:project:prj_bridge:production+reviewer",
      }),
    ).toThrow(/reviewer's own actor/);
    expect(() => boardSettings({ ...complete, BOARD_TRUSTED_PRODUCER: "github-bridge" })).toThrow(
      /bridge producer actor/,
    );
  });
});

describe("the reviewer's Board handle", () => {
  let server: Server | undefined;
  let dir: string | undefined;
  const saved = { ...process.env };
  afterEach(async () => {
    process.env = { ...saved };
    if (dir) rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  /** A stand-in gateway that records what each request carried. */
  async function recordingGateway(): Promise<{ url: string; seen: IncomingHttpHeaders[] }> {
    const seen: IncomingHttpHeaders[] = [];
    server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          principal: { id: "vercel:project:prj_bridge:production", kind: "deployment" },
          actor: "vercel:project:prj_bridge:production+reviewer",
        }),
      );
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${((server as Server).address() as AddressInfo).port}/api/board-gateway`,
      seen,
    };
  }

  it("calls the gateway with the reviewer access key and leaves the profile to the gateway", async () => {
    const gateway = await recordingGateway();
    dir = mkdtempSync(join(tmpdir(), "reviewer-key-"));
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, "reviewer-access-key\n");
    process.env.BOARD_PROFILE = "someone-else";

    await reviewerBoard({ gatewayUrl: gateway.url, keyFile })
      .me()
      .catch(() => {});

    expect(gateway.seen.length).toBeGreaterThan(0);
    for (const headers of gateway.seen) {
      expect(headers.authorization).toBe("Bearer reviewer-access-key");
      expect(headers["x-board-profile"]).toBeUndefined();
    }
  });

  it("fails closed, without the value, when the reviewer access key is missing or empty", () => {
    const keys = mkdtempSync(join(tmpdir(), "reviewer-key-"));
    dir = keys;
    const empty = join(keys, "key");
    writeFileSync(empty, "\n");
    const gatewayUrl = "https://bridge.example.com/api/board-gateway";

    expect(() => reviewerBoard({ gatewayUrl, keyFile: join(keys, "absent") })).toThrow(
      /Reviewer access key is unreadable/,
    );
    expect(() => reviewerBoard({ gatewayUrl, keyFile: empty })).toThrow(
      /Reviewer access key is empty/,
    );
  });
});
