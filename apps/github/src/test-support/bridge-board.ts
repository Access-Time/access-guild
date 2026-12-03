import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

export const BRIDGE_PRINCIPAL = "vercel:project:prj_bridge:production";
/** The agent registry channel the bridge keeps, by its default name. */
export const REGISTRY_CHANNEL = "agents";
/** What the bridge deployment's OIDC token stands for on the local board. */
const BRIDGE_TOKEN = "bridge-board-token-for-tests";

/** One request as it reached Board: what the board saw of its route, profile and narrowing. */
export interface BoardRequest {
  method: string;
  path: string;
  profile: string | null;
  can: string | null;
  /** The request body as Board received it. */
  body: string;
}

/**
 * A local Board reached over real HTTP that authenticates the bridge deployment as its project
 * principal, with the grants the hosted board gives it (`<channel>=read,post,label` and
 * `agents=read,post,label` for production).
 * While it runs, `BOARD_URL` and `BOARD_TOKEN` point Board handles made with `board()` at it as
 * the bridge, as the deployment's OIDC token does on Vercel.
 */
export interface BridgeBoard {
  /** The board's API URL, `BOARD_URL` for the bridge. */
  url: string;
  /** The board's own handle, for observing and arranging as an operator would. */
  team: Board;
  /** Every request that reached Board over HTTP, in order. */
  requests: BoardRequest[];
  close(): Promise<void>;
}

export async function startBridgeBoard(channel = "review"): Promise<BridgeBoard> {
  let team: Board | undefined;
  const requests: BoardRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      method: req.method ?? "GET",
      path: (req.url ?? "").replace(/^\/api\/board/, "").replace(/\?.*$/, ""),
      profile: header(req.headers["x-board-profile"]),
      can: header(req.headers["x-board-can"]),
      body: Buffer.concat(chunks).toString(),
    });
    const response = await (team as Board).fetch(
      new Request(`${origin}${req.url}`, {
        method: req.method ?? "GET",
        headers: req.headers as Record<string, string>,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `${origin}/api/board`;
  team = board({
    backend: local({ memory: true }),
    url,
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === BRIDGE_TOKEN
        ? { id: BRIDGE_PRINCIPAL, kind: "deployment", handle: "access-guild-bridge" }
        : null,
  });
  // As on the hosted board: the bridge project's production deployment may work review tasks
  // and keep the agent registry.
  await team.createGrant({
    principals: [{ kind: "project", project: "prj_bridge", environments: ["production"] }],
    can: { [channel]: ["read", "post", "label"], [REGISTRY_CHANNEL]: ["read", "post", "label"] },
  });
  const saved = { BOARD_URL: process.env.BOARD_URL, BOARD_TOKEN: process.env.BOARD_TOKEN };
  process.env.BOARD_URL = url;
  process.env.BOARD_TOKEN = BRIDGE_TOKEN;

  return {
    url,
    team,
    requests,
    async close() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      // A publication watcher's tail long-polls the board until the process ends.
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function header(value: string | string[] | undefined): string | null {
  return value === undefined ? null : Array.isArray(value) ? value.join(", ") : value;
}
