import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseReviewTaskText } from "@access-guild/contracts";
import { agentKeyFingerprint, sessionChallenge } from "@access-guild/contracts/agent-pairing";
import {
  formatReviewResult,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { type Board, board } from "@vercel/board";
import {
  AGENTS_ROUTE,
  BOARD_GATEWAY_ROUTE,
  BOARD_ROUTE,
  buildOutput,
  REPOSITORY_ACCESS_ROUTE,
  WEBHOOK_ROUTE,
} from "../../scripts/build.ts";
import { BRIDGE_PRINCIPAL, startBridgeBoard } from "./bridge-board.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

export { BRIDGE_PRINCIPAL } from "./bridge-board.ts";
/** The bridge project's `AGENT_ADMIN_SECRET` in the rehearsal. */
export const AGENT_ADMIN_SECRET = "agent-admin-secret-for-rehearsal-0123456789";
/**
 * The reviewer as Board knows it: the bridge's principal with the `reviewer` profile, the actor
 * the Board gateway gives every call the reviewer makes through it.
 */
export const REVIEWER_ACTOR = `${BRIDGE_PRINCIPAL}+reviewer`;

/**
 * A local rehearsal of the hosted bridge: the built Vercel functions (webhook, repository
 * access, the Board gateway, agent pairing, the Board function) served
 * over real HTTP the way the Node launcher calls them, the GitHub double, and a local Board
 * reached over HTTP that authenticates the bridge as its project principal. It proves the bundle and raw-body path,
 * never hosted behavior.
 */
export interface Rehearsal {
  /** Deployed-shape webhook URL of the built function. */
  webhookUrl: string;
  /** Deployed-shape URL of the built repository-access function. */
  repositoryAccessUrl: string;
  repositoryAccessFunctionDir: string;
  /** Deployed-shape Board API URL of the built Board gateway function: the reviewer's `BOARD_URL`. */
  boardGatewayUrl: string;
  boardGatewayFunctionDir: string;
  /** Deployed-shape URL of the built agent pairing function (`/api/agents`). */
  agentsUrl: string;
  agentsFunctionDir: string;
  /** Deployed-shape URL of the built Board function, which runs the publication watcher. */
  boardRouteUrl: string;
  boardFunctionDir: string;
  /** The Build Output API tree the deployment would serve. */
  outputDir: string;
  functionDir: string;
  /** The Board's own handle, for observing tasks as an operator would. */
  team: Board;
  /** The reviewer's handle, as `REVIEWER_ACTOR`: what the Board gateway forwards its calls as. */
  reviewer: Board;
  github: GitHubDouble;
  /**
   * Pairs a reviewer machine named `name` with the built agents function, as `pnpm factory setup`
   * does with a pairing code: its new agent key (PKCS#8 PEM, for an `AGENT_KEY_FILE`) and a
   * session token for it, which the built Board gateway and repository access accept.
   */
  pairReviewer(name: string): Promise<{ agentKey: string; sessionToken: string }>;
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
  const repositoryAccessFunctionDir = join(output, "functions", `${REPOSITORY_ACCESS_ROUTE}.func`);
  const boardGatewayFunctionDir = join(output, "functions", `${BOARD_GATEWAY_ROUTE}.func`);
  const boardFunctionDir = join(output, "functions", `${BOARD_ROUTE}.func`);
  const agentsFunctionDir = join(output, "functions", `${AGENTS_ROUTE}.func`);
  const github = await startGitHubDouble();

  const bridgeBoard = await startBridgeBoard(channel);
  const { team } = bridgeBoard;
  // Made while BOARD_URL and BOARD_TOKEN name the bridge, as the gateway's handle is.
  const reviewer = board().as("reviewer");

  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey.replaceAll("\n", "\\n"),
    GITHUB_ALLOWED_REPOSITORIES: "acme/web, acme/api",
    GITHUB_API_URL: github.url,
    BOARD_REVIEW_CHANNEL: channel,
    AGENT_ADMIN_SECRET,
    BOARD_REVIEWER_ACTOR: REVIEWER_ACTOR,
  });
  // Each route served by its own built function, as Vercel routes the deployment.
  const webhook = await import(pathToFileURL(join(functionDir, "index.mjs")).href);
  const access = await import(pathToFileURL(join(repositoryAccessFunctionDir, "index.mjs")).href);
  const gateway = await import(pathToFileURL(join(boardGatewayFunctionDir, "index.mjs")).href);
  const boardRoute = await import(pathToFileURL(join(boardFunctionDir, "index.mjs")).href);
  const agents = await import(pathToFileURL(join(agentsFunctionDir, "index.mjs")).href);
  const [bridgeServer, bridgeOrigin] = await listen((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith(`/${REPOSITORY_ACCESS_ROUTE}`)) return access.default(req, res);
    if (url.startsWith(`/${AGENTS_ROUTE}`)) return agents.default(req, res);
    // The gateway's prefix starts with the Board function's: match it first.
    if (url.startsWith(`/${BOARD_GATEWAY_ROUTE}`)) return gateway.default(req, res);
    if (url.startsWith(`/${BOARD_ROUTE}`)) return boardRoute.default(req, res);
    return webhook.default(req, res);
  });

  return {
    webhookUrl: `${bridgeOrigin}/${WEBHOOK_ROUTE}`,
    repositoryAccessUrl: `${bridgeOrigin}/${REPOSITORY_ACCESS_ROUTE}`,
    repositoryAccessFunctionDir,
    boardGatewayUrl: `${bridgeOrigin}/${BOARD_GATEWAY_ROUTE}`,
    boardGatewayFunctionDir,
    agentsUrl: `${bridgeOrigin}/${AGENTS_ROUTE}`,
    agentsFunctionDir,
    boardRouteUrl: `${bridgeOrigin}/${BOARD_ROUTE}`,
    boardFunctionDir,
    outputDir: output,
    functionDir,
    team,
    reviewer,
    github,
    async pairReviewer(name) {
      const agentsUrl = `${bridgeOrigin}/${AGENTS_ROUTE}`;
      const post = async (path: string, body: unknown, authorization?: string) => {
        const response = await fetch(`${agentsUrl}/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(authorization ? { authorization } : {}),
          },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`${path} failed: ${response.status}`);
        return response.json() as Promise<Record<string, unknown>>;
      };
      const { code } = await post(
        "pairing-codes",
        { name, roles: ["reviewer"] },
        `Bearer ${AGENT_ADMIN_SECRET}`,
      );
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const raw = publicKey.export({ format: "jwk" }).x as string;
      await post("pair", { code, name, publicKey: raw });
      const challenge = {
        fingerprint: agentKeyFingerprint(raw),
        role: "reviewer" as const,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: randomBytes(16).toString("base64url"),
      };
      const signature = sign(null, Buffer.from(sessionChallenge(challenge)), privateKey);
      const { token } = await post("session", {
        ...challenge,
        signature: signature.toString("base64url"),
      });
      return {
        agentKey: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
        sessionToken: String(token),
      };
    },
    async close() {
      process.env = saved;
      await github.close();
      await new Promise((resolve) => bridgeServer.close(resolve));
      await bridgeBoard.close();
    },
  };
}

/**
 * The reviewer's side of an admitted review task, as the Docker reviewer writes it: a claim, an
 * accepted FAIL report on `src/app.ts` (one finding on line 2, one outside the diff) stored as
 * the reviewer's reply, and a completion naming it.
 */
export async function reviewerCompletes(rehearsal: Rehearsal, taskId: string): Promise<void> {
  const { reviewer } = rehearsal;
  const claim = await reviewer.tasks.claim(taskId, { lease: 300 });
  const request = parseReviewTaskText(claim.task.text);
  const report: ReviewReport = {
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId,
      attemptId: `review-${taskId}-e1-a1`,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
      },
    },
    verdict: "FAIL",
    confidence: { score: 3, rationale: "One defect is visible." },
    explanation: "Adds two lines to the app.",
    coverage: { standards: "performed", spec: "unavailable" },
    findings: [
      {
        axis: "standards",
        severity: "blocking",
        title: "Unchecked input",
        detail: "The added line trusts its input.",
        location: { path: "src/app.ts", line: 2 },
        source: "AGENTS.md",
      },
      {
        axis: "standards",
        severity: "note",
        title: "Unchanged helper",
        detail: "The helper above still rounds.",
        location: { path: "src/app.ts", line: 40 },
      },
    ],
    limitations: ["Static inspection only."],
    sessions: [],
    inspection: { files: ["src/app.ts"], gaps: [] },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  const file = await reviewer.upload({ data: bytes, name: "review-report.json" });
  const stored = await reviewer.reply(taskId, { text: "report", attachments: [file] });
  await claim.complete(
    formatReviewResult({
      schema: REVIEW_RESULT_SCHEMA,
      attemptId: report.binding.attemptId,
      verdict: "FAIL",
      report: {
        message: stored.id,
        attachment: file.id,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }),
  );
}
