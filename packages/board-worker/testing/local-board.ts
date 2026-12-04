import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { gatewayBoard } from "../src/gateway-board.ts";

/** The principal of every handle here; the profile tells producer, worker and outsider apart. */
export const PRINCIPAL = "vercel:project:prj_factory:production";
const TOKEN = "board-token-for-tests";

/**
 * A local Board over real HTTP, as a worker reaches a hosted board: one principal whose `producer`
 * profile makes the worker's tasks, whose `worker` profile works them and whose `outsider` profile
 * is another writer of the same principal that the worker must not trust. It proves the lifecycle
 * against Board's claim and lease semantics, never hosted behavior.
 */
export interface LocalBoard {
  producer: Board;
  outsider: Board;
  /** A worker process: its own connection to Board, with its own claims. */
  workerProcess(key?: string): Promise<WorkerProcess>;
  trustedProducer: string;
  workerActor: string;
  close(): Promise<void>;
}

export interface WorkerProcess {
  board: Board;
  /**
   * After `kill()`, or once a request matching `killOn` is about to be sent, none of its requests
   * reach Board, as when its container dies mid-work: it never releases its claim.
   */
  killOn(match: (request: { method: string; path: string }) => boolean): void;
  killed(): boolean;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function startLocalBoard(channel: string): Promise<LocalBoard> {
  const saved = { BOARD_URL: process.env.BOARD_URL, BOARD_TOKEN: process.env.BOARD_TOKEN };
  const servers: Server[] = [];
  const team = board({
    backend: local({ memory: true }),
    url: "http://local/api/board",
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === TOKEN ? { id: PRINCIPAL, kind: "deployment", handle: "factory" } : null,
  });
  await team.createGrant({
    principals: [{ kind: "project", project: "prj_factory", environments: ["production"] }],
    can: { [channel]: ["read", "post", "label"] },
  });

  /** A connection to Board that a worker process makes, which can be cut off. */
  async function connection(): Promise<{ url: string; process: Omit<WorkerProcess, "board"> }> {
    let dead = false;
    let match: ((request: { method: string; path: string }) => boolean) | null = null;
    const server = createServer(async (req, res) => {
      const method = req.method ?? "GET";
      const path = (req.url ?? "").replace(/^\/api\/board/, "").replace(/\?.*$/, "");
      if (!dead && match?.({ method, path })) dead = true;
      if (dead) {
        req.socket.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const response = await team.fetch(
        new Request(`http://local${req.url}`, {
          method,
          headers: new Headers(req.headers as Record<string, string>),
          ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        }),
      );
      const headers = Object.fromEntries(response.headers);
      delete headers["content-encoding"];
      delete headers["content-length"];
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    servers.push(server);
    const url = await listen(server);
    return {
      url: `${url}/api/board`,
      process: {
        killOn: (next) => {
          match = next;
        },
        killed: () => dead,
      },
    };
  }

  const shared = await connection();
  const handle = (url: string) => gatewayBoard({ url, key: TOKEN });
  return {
    producer: handle(shared.url).as("producer"),
    outsider: handle(shared.url).as("outsider"),
    async workerProcess(key = TOKEN) {
      const own = await connection();
      return { board: gatewayBoard({ url: own.url, key }).as("worker"), ...own.process };
    },
    trustedProducer: `${PRINCIPAL}+producer`,
    workerActor: `${PRINCIPAL}+worker`,
    async close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}
