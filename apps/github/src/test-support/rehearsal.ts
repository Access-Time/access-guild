import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import {
  BOARD_ROUTE,
  buildOutput,
  REPOSITORY_ACCESS_ROUTE,
  WEBHOOK_ROUTE,
} from "../../scripts/build.ts";
import { RECONCILE_ROUTE } from "../reconcile-schedule.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

export const BRIDGE_PRINCIPAL = "vercel:project:prj_bridge:production";
/** The bridge project's `CRON_SECRET` in the rehearsal, as Vercel would send it to the cron. */
export const CRON_SECRET = "cron-secret-for-rehearsal-0123456789";
/** The bridge project's `REVIEWER_ACCESS_KEY` in the rehearsal. */
export const REVIEWER_ACCESS_KEY = "reviewer-access-key-for-rehearsal-0123456789";
const BOARD_TOKEN = "board-token-for-tests";
/** The reviewer as the rehearsal's Board knows it: the board's own handle with its profile. */
export const REVIEWER_ACTOR = "board:client:reviewer";

/**
 * A local rehearsal of the hosted bridge: the built Vercel function served over real HTTP the
 * way the Node launcher calls it, the GitHub double, and a local Board reached over HTTP that
 * authenticates the bridge as its project principal. It proves the bundle and raw-body path,
 * never hosted behavior.
 */
export interface Rehearsal {
  /** Deployed-shape webhook URL of the built function. */
  webhookUrl: string;
  /** Deployed-shape reconciliation URL of the built function. */
  reconcileUrl: string;
  /** Deployed-shape URL of the built repository-access function. */
  repositoryAccessUrl: string;
  repositoryAccessFunctionDir: string;
  /** Deployed-shape URL of the built Board function, which runs the publication watcher. */
  boardRouteUrl: string;
  boardFunctionDir: string;
  /** The Build Output API tree, including the `crons` the deployment would register. */
  outputDir: string;
  functionDir: string;
  reconcileFunctionDir: string;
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
  const reconcileFunctionDir = join(output, "functions", `${RECONCILE_ROUTE}.func`);
  const repositoryAccessFunctionDir = join(output, "functions", `${REPOSITORY_ACCESS_ROUTE}.func`);
  const boardFunctionDir = join(output, "functions", `${BOARD_ROUTE}.func`);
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
    CRON_SECRET,
    REVIEWER_ACCESS_KEY,
    BOARD_URL: boardUrl,
    BOARD_TOKEN,
    BOARD_REVIEWER_ACTOR: REVIEWER_ACTOR,
  });
  // Each route served by its own built function, as Vercel routes the deployment.
  const webhook = await import(pathToFileURL(join(functionDir, "index.mjs")).href);
  const reconcile = await import(pathToFileURL(join(reconcileFunctionDir, "index.mjs")).href);
  const access = await import(pathToFileURL(join(repositoryAccessFunctionDir, "index.mjs")).href);
  const boardRoute = await import(pathToFileURL(join(boardFunctionDir, "index.mjs")).href);
  const [bridgeServer, bridgeOrigin] = await listen((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith(`/${RECONCILE_ROUTE}`)) return reconcile.default(req, res);
    if (url.startsWith(`/${REPOSITORY_ACCESS_ROUTE}`)) return access.default(req, res);
    if (url.startsWith(`/${BOARD_ROUTE}`)) return boardRoute.default(req, res);
    return webhook.default(req, res);
  });

  return {
    webhookUrl: `${bridgeOrigin}/${WEBHOOK_ROUTE}`,
    reconcileUrl: `${bridgeOrigin}/${RECONCILE_ROUTE}`,
    repositoryAccessUrl: `${bridgeOrigin}/${REPOSITORY_ACCESS_ROUTE}`,
    repositoryAccessFunctionDir,
    boardRouteUrl: `${bridgeOrigin}/${BOARD_ROUTE}`,
    boardFunctionDir,
    outputDir: output,
    functionDir,
    reconcileFunctionDir,
    team,
    github,
    async close() {
      process.env = saved;
      await github.close();
      // The publication watcher's tail long-polls the board until the process ends.
      boardServer.closeAllConnections();
      await Promise.all(
        [bridgeServer, boardServer].map((s) => new Promise((resolve) => s.close(resolve))),
      );
    },
  };
}
