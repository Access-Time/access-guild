import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { buildOutput, WEBHOOK_ROUTE } from "../../scripts/build.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

export const BRIDGE_PRINCIPAL = "vercel:project:prj_bridge:production";
const BOARD_TOKEN = "board-token-for-tests";

/**
 * A local rehearsal of the hosted bridge: the built Vercel function served over real HTTP the
 * way the Node launcher calls it, the GitHub double, and a local Board reached over HTTP that
 * authenticates the bridge as its project principal. It proves the bundle and raw-body path,
 * never hosted behavior.
 */
export interface Rehearsal {
  /** Deployed-shape webhook URL of the built function. */
  webhookUrl: string;
  functionDir: string;
  /** The Board's own handle, for observing tasks as an operator would. */
  team: Board;
  github: GitHubDouble;
  close(): Promise<void>;
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => unknown,
): Promise<[Server, string]> {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

export async function startRehearsal(channel = "review"): Promise<Rehearsal> {
  const output = await buildOutput(mkdtempSync(join(tmpdir(), "bridge-output-")));
  const functionDir = join(output, "functions", `${WEBHOOK_ROUTE}.func`);
  const github = await startGitHubDouble();

  let team: Board | undefined;
  const [boardServer, origin] = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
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
  const boardUrl = `${origin}/api/board`;
  team = board({
    backend: local({ memory: true }),
    url: boardUrl,
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === BOARD_TOKEN
        ? { id: BRIDGE_PRINCIPAL, kind: "deployment", handle: "access-guild-bridge" }
        : null,
  });
  // As on the hosted board: the bridge project's production deployment may write review tasks.
  await team.createGrant({
    principals: [{ kind: "project", project: "prj_bridge", environments: ["production"] }],
    can: { [channel]: ["read", "post", "label"] },
  });

  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey.replaceAll("\n", "\\n"),
    GITHUB_ALLOWED_REPOSITORIES: "acme/web, acme/api",
    GITHUB_API_URL: github.url,
    BOARD_REVIEW_CHANNEL: channel,
    BOARD_URL: boardUrl,
    BOARD_TOKEN,
  });
  const fn = await import(pathToFileURL(join(functionDir, "index.mjs")).href);
  const [bridgeServer, bridgeOrigin] = await listen(fn.default);

  return {
    webhookUrl: `${bridgeOrigin}/${WEBHOOK_ROUTE}`,
    functionDir,
    team,
    github,
    async close() {
      process.env = saved;
      await github.close();
      await Promise.all(
        [bridgeServer, boardServer].map((s) => new Promise((resolve) => s.close(resolve))),
      );
    },
  };
}
