import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentKey, requestSession } from "@access-guild/agent-runtime/agent-session";
import {
  GATEWAY_ADMIN_SECRET,
  type ServedBoardGateway,
  serveBoardGateway,
} from "@access-guild/bridge/testing/board-gateway";
import { agentKeyFingerprint } from "@access-guild/contracts/agent-pairing";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { gatewayBoard } from "../src/board/board-gateway.ts";
import { listen } from "./local-board.ts";

export const BRIDGE_PRINCIPAL = "vercel:project:prj_bridge:production";
export const BRIDGE_PRODUCER = `${BRIDGE_PRINCIPAL}+bridge`;
const BRIDGE_TOKEN = "bridge-board-token-for-tests";
const realNow = Date.now;

export interface AgentBoard {
  agent: Board;
  agentProcess(): Board;
  killableProcess(killOn?: (request: { method: string; path: string }) => boolean): Promise<{
    board: Board;
    kill(): void;
    killed(): boolean;
  }>;
  bridge: Board;
  bridgeDeployment: Board;
  impostor: Board;
  trustedProducer: string;
  agentToken: string;
  settings: { gatewayUrl: string; agentKeyFile: string };
  pair(name?: string): Promise<{ fingerprint: string }>;
  revoke(name?: string): Promise<void>;
  gateway: Pick<ServedBoardGateway, "config" | "logs" | "url" | "agentsUrl"> &
    Required<Pick<ServedBoardGateway, "repositoryAccess">>;
  intercept(fault: Fault | null): void;
  close(): Promise<void>;
}

export type Fault = (request: {
  method: string;
  path: string;
  query: URLSearchParams;
  forward(): Promise<Response>;
  send(method: string, path: string, body?: unknown): Promise<Response>;
}) => Response | undefined | Promise<Response | undefined>;

const HOP_BY_HOP = new Set(["host", "connection", "content-length", "transfer-encoding"]);

async function answer(res: ServerResponse, response: Response) {
  const headers = Object.fromEntries(response.headers);
  delete headers["content-encoding"];
  delete headers["content-length"];
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export interface AgentBoardSetup {
  role: AgentRole;
  channel?: string;
}

export async function startAgentBoard({
  role,
  channel = "review",
}: AgentBoardSetup): Promise<AgentBoard> {
  const saved = { BOARD_URL: process.env.BOARD_URL, BOARD_TOKEN: process.env.BOARD_TOKEN };
  const servers: Server[] = [];
  const dir = mkdtempSync(join(tmpdir(), `${role}-key-`));

  let team: Board | undefined;
  let boardOrigin = "";
  const connection = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers(req.headers as Record<string, string>);
    headers.set("authorization", `Bearer ${BRIDGE_TOKEN}`);
    const method = req.method ?? "GET";
    await answer(
      res,
      await (team as Board).fetch(
        new Request(`${boardOrigin}${req.url}`, {
          method,
          headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        }),
      ),
    );
  });
  servers.push(connection);
  boardOrigin = await listen(connection);
  const boardUrl = `${boardOrigin}/api/board`;
  team = board({
    backend: local({ memory: true }),
    url: boardUrl,
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === BRIDGE_TOKEN
        ? { id: BRIDGE_PRINCIPAL, kind: "deployment", handle: "access-guild-bridge" }
        : null,
  });
  await team.createGrant({
    principals: [{ kind: "project", project: "prj_bridge", environments: ["production"] }],
    can: {
      [channel]: ["read", "post", "label"],
      [`${channel}-elsewhere`]: ["read", "post", "label"],
      agents: ["read", "post", "label"],
    },
  });

  process.env.BOARD_URL = boardUrl;
  const deployment = board();
  const gateway = await serveBoardGateway({
    board: deployment,
    boardChannel: channel,
    repositoryAccess: { board: deployment.as("bridge"), allowedRepositories: ["acme/web"] },
    now: () => realNow(),
  });
  const agentKeyFile = join(dir, "agent-key");
  const admin = (path: string, body: unknown) =>
    fetch(`${gateway.agentsUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${GATEWAY_ADMIN_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const pair = async (name: string) => {
    const { code } = (await (await admin("/pairing-codes", { name, roles: [role] })).json()) as {
      code: string;
    };
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "jwk" }).x as string;
    const paired = await fetch(`${gateway.agentsUrl}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name, publicKey: raw }),
    });
    if (paired.status !== 201) throw new Error(`pairing failed: ${paired.status}`);
    rmSync(agentKeyFile, { force: true });
    writeFileSync(agentKeyFile, privateKey.export({ format: "pem", type: "pkcs8" }) as string, {
      mode: 0o600,
    });
    return { fingerprint: agentKeyFingerprint(raw) };
  };
  await pair(`${role}-machine`);
  const { token } = await requestSession({
    bridgeUrl: new URL(gateway.agentsUrl).origin,
    key: readAgentKey(agentKeyFile),
    role,
  });

  let fault: Fault | null = null;
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${gateway.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = req.url ?? "";
    const path = url.replace(/^\/api\/board-gateway/, "").replace(/\?.*$/, "");
    const method = req.method ?? "GET";
    if (url.startsWith("/api/agents")) {
      const agents = await fetch(`${gateway.agentsUrl}${url.slice("/api/agents".length)}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: Buffer.concat(chunks) }),
      });
      await answer(res, agents);
      return;
    }
    const forward = () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name)) {
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
      }
      return fetch(`${gateway.url}${url.replace(/^\/api\/board-gateway/, "")}`, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      });
    };
    const query = new URL(url, "http://agent").searchParams;
    try {
      const injected = await fault?.({ method, path, query, forward, send });
      await answer(res, injected ?? (await forward()));
    } catch {
      req.socket.destroy();
    }
  };
  const front = createServer(handle);
  servers.push(front);
  const settings = { gatewayUrl: `${await listen(front)}/api/board-gateway`, agentKeyFile };

  const agentProcess = () => gatewayBoard({ url: settings.gatewayUrl, key: token });
  const agent = agentProcess();
  return {
    agent,
    agentProcess,
    async killableProcess(killOn) {
      let dead = false;
      const own = createServer((req, res) => {
        const path = (req.url ?? "").replace(/^\/api\/board-gateway/, "").replace(/\?.*$/, "");
        if (!dead && killOn?.({ method: req.method ?? "GET", path })) dead = true;
        if (dead) {
          req.socket.destroy();
          return;
        }
        handle(req, res);
      });
      servers.push(own);
      const ownUrl = `${await listen(own)}/api/board-gateway`;
      return {
        board: gatewayBoard({ url: ownUrl, key: token }),
        kill: () => {
          dead = true;
        },
        killed: () => dead,
      };
    },
    bridge: deployment.as("bridge"),
    bridgeDeployment: deployment,
    impostor: team.as("impostor"),
    trustedProducer: BRIDGE_PRODUCER,
    agentToken: token,
    settings,
    pair: (name = "test-machine") => pair(name),
    async revoke(name = "test-machine") {
      const revoked = await admin("/revoke", { name });
      if (revoked.status !== 200) throw new Error(`revocation failed: ${revoked.status}`);
    },
    gateway: gateway as AgentBoard["gateway"],
    intercept(next) {
      fault = next;
    },
    async close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await gateway.close();
      for (const open of servers) {
        open.closeAllConnections();
        await new Promise((resolve) => open.close(resolve));
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
