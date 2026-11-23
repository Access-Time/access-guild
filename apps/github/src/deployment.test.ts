import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseReviewTaskText } from "@access-guild/contracts";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildOutput, WEBHOOK_ROUTE } from "../scripts/build.ts";
import { pullRequestEvent, sign, WEBHOOK_SECRET } from "./test-support/deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./test-support/github-double.ts";

/**
 * The built Vercel function, served over real HTTP the way the Node launcher calls it, against
 * the GitHub double and a local Board reached over HTTP as the bridge's project principal.
 * This proves the bundle and raw-body path; hosted acceptance still needs the real deployment.
 */
const BRIDGE_PRINCIPAL = "vercel:project:prj_bridge:production";
const BOARD_TOKEN = "board-token-for-tests";
const HEAD = "d".repeat(40);
const PR = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 7,
  headSha: HEAD,
  baseSha: "e".repeat(40),
};

let github: GitHubDouble;
let boardServer: Server;
let bridgeServer: Server;
let team: Board;
let bridgeUrl: string;
let functionDir: string;
const saved = { ...process.env };

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => unknown,
): Promise<[Server, string]> {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

beforeAll(async () => {
  const output = await buildOutput(mkdtempSync(join(tmpdir(), "bridge-output-")));
  functionDir = join(output, "functions", `${WEBHOOK_ROUTE}.func`);

  github = await startGitHubDouble();
  github.install(77, [PR.repositoryId]);
  github.addPullRequest(PR);

  let origin: string;
  [boardServer, origin] = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const response = await team.fetch(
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
    can: { review: ["read", "post", "label"] },
  });

  Object.assign(process.env, {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey.replaceAll("\n", "\\n"),
    GITHUB_ALLOWED_REPOSITORIES: "acme/web, acme/api",
    GITHUB_API_URL: github.url,
    BOARD_REVIEW_CHANNEL: "review",
    BOARD_URL: boardUrl,
    BOARD_TOKEN,
  });
  const fn = await import(pathToFileURL(join(functionDir, "index.mjs")).href);
  [bridgeServer, bridgeUrl] = await listen(fn.default);
}, 30_000);

afterAll(async () => {
  process.env = saved;
  await github.close();
  await Promise.all(
    [bridgeServer, boardServer].map((s) => new Promise((resolve) => s.close(resolve))),
  );
});

function post(body: string, headers: Record<string, string>) {
  return fetch(`${bridgeUrl}/${WEBHOOK_ROUTE}`, {
    method: "POST",
    headers: { "x-github-event": "pull_request", "x-github-delivery": "deploy-1", ...headers },
    body,
  });
}

describe("built bridge function", () => {
  it("is a Node.js 24 function that receives raw request bodies", () => {
    expect(JSON.parse(readFileSync(join(functionDir, ".vc-config.json"), "utf8"))).toEqual({
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      maxDuration: 15,
    });
  });

  it("rejects a tampered delivery over HTTP", async () => {
    const body = JSON.stringify(pullRequestEvent(PR));
    const response = await post(body.replace('"number":7', '"number":8'), {
      "x-hub-signature-256": sign(body),
    });

    expect(response.status).toBe(401);
  });

  it("admits a signed delivery as a task from the bridge project's producer profile", async () => {
    const body = JSON.stringify(pullRequestEvent(PR), null, 1);
    const response = await post(body, { "x-hub-signature-256": sign(body) });

    expect(response.status).toBe(202);
    const { tasks } = await team.tasks.list({ channel: "review", state: "all" });
    expect(tasks).toHaveLength(1);
    // Owner is the authenticated principal reviewers trust; the profile only attributes it.
    expect(tasks[0]?.message.task).toMatchObject({
      owner: BRIDGE_PRINCIPAL,
      by: `${BRIDGE_PRINCIPAL}+github-bridge`,
      state: "ready",
    });
    expect(parseReviewTaskText(tasks[0]?.message.text ?? "").pullRequest.head.sha).toBe(HEAD);
  }, 15_000);

  it("reports missing configuration by name", async () => {
    delete process.env.GITHUB_APP_ID;
    const body = JSON.stringify(pullRequestEvent(PR));
    const response = await post(body, { "x-hub-signature-256": sign(body) });
    process.env.GITHUB_APP_ID = github.appId;

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      reason: "bridge misconfigured: GITHUB_APP_ID is not set",
    });
  });
});
