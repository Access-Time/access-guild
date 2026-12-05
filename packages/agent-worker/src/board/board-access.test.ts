import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentBoardOptions,
  agentBoardAccess,
  agentCredential,
  boardSettings as settingsOf,
} from "./board-access.ts";

const REVIEWER: AgentBoardOptions = {
  role: "reviewer",
  deadline: { setting: "REVIEW_DEADLINE_MINUTES", defaultMinutes: 20 },
};
const boardSettings = (env: NodeJS.ProcessEnv) => settingsOf(env, REVIEWER);

const PRINCIPAL = "vercel:project:prj_bridge:production";
const BRIDGE_PRODUCER = `${PRINCIPAL}+bridge`;
const complete = {
  BOARD_CHANNEL: "review",
  BOARD_TRUSTED_PRODUCER: BRIDGE_PRODUCER,
  BRIDGE_URL: "https://bridge.example.com/api/github/repository-access",
};

describe("Board settings of the reviewer", () => {
  it("leaves the worker off when no review channel is configured", () => {
    expect(boardSettings({})).toBeNull();
  });

  it("reaches Board through the bridge's gateway with the machine's agent key, and no Board token", () => {
    expect(
      boardSettings({
        ...complete,
        AGENT_KEY_FILE: "/run/secrets/agent",
        BOARD_TEAM: "access-time",
        BOARD_NAME: "factory",
        BOARD_TOKEN_FILE: "/run/secrets/reviewer_board_token",
      }),
    ).toEqual({
      channel: "review",
      trustedProducer: BRIDGE_PRODUCER,
      gatewayUrl: "https://bridge.example.com/api/board-gateway",
      agentKeyFile: "/run/secrets/agent",
      deadlineMs: 20 * 60_000,
    });
  });

  it("derives the gateway from the bridge origin alone too", () => {
    const settings = boardSettings({
      ...complete,
      BRIDGE_URL: "https://bridge.example.com",
    });
    expect(settings?.gatewayUrl).toBe("https://bridge.example.com/api/board-gateway");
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
    expect(() => boardSettings({ BOARD_CHANNEL: "review" })).toThrow(
      /BOARD_TRUSTED_PRODUCER \(run `pnpm factory board-setup`\) and BRIDGE_URL \(run `pnpm factory setup`\)/,
    );
  });

  it("refuses a bare principal as the trusted producer: the reviewer's own writes share it", () => {
    expect(() =>
      boardSettings({
        ...complete,
        BOARD_TRUSTED_PRODUCER: "vercel:project:prj_bridge:production",
      }),
    ).toThrow(
      "BOARD_TRUSTED_PRODUCER names a principal (vercel:project:prj_bridge:production); name the bridge producer actor vercel:project:prj_bridge:production+bridge instead: the reviewer's own writes share that principal.",
    );
  });

  it("refuses the reviewer's own actor and a handle as the trusted producer", () => {
    expect(() =>
      boardSettings({
        ...complete,
        BOARD_TRUSTED_PRODUCER: "vercel:project:prj_bridge:production+reviewer",
      }),
    ).toThrow(/reviewer's own actor/);
    expect(() => boardSettings({ ...complete, BOARD_TRUSTED_PRODUCER: "bridge" })).toThrow(
      /bridge producer actor/,
    );
  });
});

describe("Board settings of the explainer", () => {
  const explainer: AgentBoardOptions = {
    role: "explainer",
    deadline: { setting: "EXPLAIN_DEADLINE_MINUTES", defaultMinutes: 10 },
  };

  it("shares the review channel and producer, with its own deadline and agent key file", () => {
    expect(settingsOf(complete, explainer)).toMatchObject({
      channel: "review",
      trustedProducer: BRIDGE_PRODUCER,
      agentKeyFile: "/run/secrets/explainer_agent_key",
      deadlineMs: 10 * 60_000,
    });
    expect(
      settingsOf(
        { ...complete, EXPLAIN_DEADLINE_MINUTES: "3", REVIEW_DEADLINE_MINUTES: "45" },
        explainer,
      )?.deadlineMs,
    ).toBe(3 * 60_000);
    expect(() => settingsOf({ ...complete, EXPLAIN_DEADLINE_MINUTES: "0" }, explainer)).toThrow(
      /EXPLAIN_DEADLINE_MINUTES/,
    );
  });

  it("refuses any agent's actor as the trusted producer", () => {
    expect(() =>
      settingsOf({ ...complete, BOARD_TRUSTED_PRODUCER: `${PRINCIPAL}+explainer` }, explainer),
    ).toThrow(/explainer's own actor/);
    expect(() =>
      settingsOf({ ...complete, BOARD_TRUSTED_PRODUCER: `${PRINCIPAL}+reviewer` }, explainer),
    ).toThrow(/reviewer's actor/);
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

  async function recordingGateway(): Promise<{ url: string; seen: IncomingHttpHeaders[] }> {
    const seen: IncomingHttpHeaders[] = [];
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/api/agents/session") {
        res.end(
          JSON.stringify({
            token: "session-token",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            name: "laptop",
            role: "reviewer",
            fingerprint: "0123456789abcdef",
          }),
        );
        return;
      }
      seen.push(req.headers);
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

  it("calls the gateway with the machine's session token and leaves the profile to the gateway", async () => {
    const gateway = await recordingGateway();
    dir = mkdtempSync(join(tmpdir(), "reviewer-key-"));
    const agentKeyFile = join(dir, "agent-key");
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(agentKeyFile, privateKey.export({ format: "pem", type: "pkcs8" }) as string);
    process.env.BOARD_PROFILE = "someone-else";

    const access = agentBoardAccess({ gatewayUrl: gateway.url, agentKeyFile }, "reviewer");
    await access.ready();
    await access.board.me().catch(() => {});
    access.stop();

    expect(gateway.seen.length).toBeGreaterThan(0);
    for (const headers of gateway.seen) {
      expect(headers.authorization).toBe("Bearer session-token");
      expect(headers["x-board-profile"]).toBeUndefined();
    }
  });

  it("fails closed, without the value, when the agent key is missing, empty or malformed", () => {
    const keys = mkdtempSync(join(tmpdir(), "reviewer-key-"));
    dir = keys;
    const empty = join(keys, "empty");
    writeFileSync(empty, "\n");
    const malformed = join(keys, "malformed");
    writeFileSync(malformed, "not-a-key-0123456789\n");
    const gatewayUrl = "https://bridge.example.com/api/board-gateway";

    for (const agentKeyFile of [join(keys, "absent"), empty]) {
      expect(() => agentCredential({ gatewayUrl, agentKeyFile }, "reviewer")).toThrow(
        /not paired with the bridge.*pnpm factory setup/,
      );
    }
    expect(() => agentCredential({ gatewayUrl, agentKeyFile: malformed }, "reviewer")).toThrow(
      /Reviewer agent key/,
    );
    expect(() => agentCredential({ gatewayUrl, agentKeyFile: malformed }, "reviewer")).not.toThrow(
      /not-a-key/,
    );
  });
});
