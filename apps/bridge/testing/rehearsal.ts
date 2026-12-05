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
import {
  formatWalkthroughResult,
  WALKTHROUGH_REPORT_SCHEMA,
  WALKTHROUGH_RESULT_SCHEMA,
  type WalkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import { type Board, board } from "@vercel/board";
import {
  AGENTS_ROUTE,
  BOARD_GATEWAY_ROUTE,
  BOARD_ROUTE,
  buildOutput,
  REPOSITORY_ACCESS_ROUTE,
  WEBHOOK_ROUTE,
} from "../scripts/build.ts";
import { BRIDGE_PRINCIPAL, startBridgeBoard } from "./bridge-board.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

export { BRIDGE_PRINCIPAL } from "./bridge-board.ts";
export const AGENT_ADMIN_SECRET = "agent-admin-secret-for-rehearsal-0123456789";
export const REVIEWER_ACTOR = `${BRIDGE_PRINCIPAL}+reviewer`;
export const EXPLAINER_ACTOR = `${BRIDGE_PRINCIPAL}+explainer`;

export interface Rehearsal {
  webhookUrl: string;
  repositoryAccessUrl: string;
  repositoryAccessFunctionDir: string;
  boardGatewayUrl: string;
  boardGatewayFunctionDir: string;
  agentsUrl: string;
  agentsFunctionDir: string;
  boardRouteUrl: string;
  boardFunctionDir: string;
  outputDir: string;
  functionDir: string;
  team: Board;
  reviewer: Board;
  explainer: Board;
  github: GitHubDouble;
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
  const reviewer = board().as("reviewer");
  const explainer = board().as("explainer");

  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey.replaceAll("\n", "\\n"),
    GITHUB_ALLOWED_REPOSITORIES: "acme/web, acme/api",
    GITHUB_API_URL: github.url,
    BOARD_CHANNEL: channel,
    AGENT_ADMIN_SECRET,
    BOARD_REVIEWER_ACTOR: REVIEWER_ACTOR,
    BOARD_EXPLAINER_ACTOR: EXPLAINER_ACTOR,
  });
  const webhook = await import(pathToFileURL(join(functionDir, "index.mjs")).href);
  const access = await import(pathToFileURL(join(repositoryAccessFunctionDir, "index.mjs")).href);
  const gateway = await import(pathToFileURL(join(boardGatewayFunctionDir, "index.mjs")).href);
  const boardRoute = await import(pathToFileURL(join(boardFunctionDir, "index.mjs")).href);
  const agents = await import(pathToFileURL(join(agentsFunctionDir, "index.mjs")).href);
  const [bridgeServer, bridgeOrigin] = await listen((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith(`/${REPOSITORY_ACCESS_ROUTE}`)) return access.default(req, res);
    if (url.startsWith(`/${AGENTS_ROUTE}`)) return agents.default(req, res);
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
    explainer,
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

export async function explainerCompletes(rehearsal: Rehearsal, taskId: string): Promise<void> {
  const { explainer } = rehearsal;
  const claim = await explainer.tasks.claim(taskId, { lease: 300 });
  const request = parseReviewTaskText(claim.task.text);
  const report: WalkthroughReport = {
    schema: WALKTHROUGH_REPORT_SCHEMA,
    binding: {
      taskId,
      attemptId: `explain-${taskId}-e1-a1`,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
      },
    },
    walkthrough: { changed: "Adds two lines to the app.", works: "The app reads its input." },
    externalEvidence: [],
    sessions: [],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  const file = await explainer.upload({ data: bytes, name: "walkthrough-report.json" });
  const stored = await explainer.reply(taskId, { text: "walkthrough", attachments: [file] });
  await claim.complete(
    formatWalkthroughResult({
      schema: WALKTHROUGH_RESULT_SCHEMA,
      attemptId: report.binding.attemptId,
      report: {
        message: stored.id,
        attachment: file.id,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }),
  );
}
