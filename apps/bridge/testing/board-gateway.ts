import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Board, board } from "@vercel/board";
import { REGISTRY_PROFILE } from "../src/agent-registry.ts";
import { type AgentsConfig, createAgentsHandler } from "../src/agents.ts";
import {
  type BoardGatewayBoard,
  type BoardGatewayConfig,
  createBoardGatewayHandler,
} from "../src/board-gateway.ts";
import { toNodeHandler } from "../src/node-adapter.ts";
import {
  createRepositoryAccessHandler,
  type RepositoryAccessBoard,
} from "../src/repository-access.ts";
import { type BridgeBoard, REGISTRY_CHANNEL, startBridgeBoard } from "./bridge-board.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

export const GATEWAY_ADMIN_SECRET = "agent-admin-secret-for-gateway-0123456789";

export interface BoardGateway {
  url: string;
  agentsUrl: string;
  agents: AgentsConfig;
  board: BridgeBoard;
  producer: Board;
  config: BoardGatewayConfig;
  logs: Record<string, unknown>[];
  close(): Promise<void>;
}

export async function startBoardGateway(channel = "review"): Promise<BoardGateway> {
  const bridgeBoard = await startBridgeBoard(channel);
  const bridge = board();
  const gateway = await serveBoardGateway({ board: bridge, boardChannel: channel });

  return {
    url: gateway.url,
    agentsUrl: gateway.agentsUrl,
    agents: gateway.agents,
    board: bridgeBoard,
    producer: bridge.as("bridge"),
    config: gateway.config,
    logs: gateway.logs,
    async close() {
      await gateway.close();
      await bridgeBoard.close();
    },
  };
}

export interface ServedBoardGateway {
  url: string;
  agentsUrl: string;
  agents: AgentsConfig;
  config: BoardGatewayConfig;
  logs: Record<string, unknown>[];
  repositoryAccess?: { url: string; github: GitHubDouble };
  close(): Promise<void>;
}

export async function serveBoardGateway(options: {
  board: BoardGatewayBoard;
  boardChannel?: string;
  repositoryAccess?: { board: RepositoryAccessBoard; allowedRepositories: readonly string[] };
  now?: () => number;
}): Promise<ServedBoardGateway> {
  const boardChannel = options.boardChannel ?? "review";
  const config: BoardGatewayConfig = {
    boardChannel,
    agentAdminSecret: GATEWAY_ADMIN_SECRET,
  };
  const agentsConfig: AgentsConfig = {
    agentAdminSecret: GATEWAY_ADMIN_SECRET,
    registryChannel: REGISTRY_CHANNEL,
  };
  const logs: Record<string, unknown>[] = [];
  const agents = toNodeHandler(
    createAgentsHandler({
      config: () => ({ ...agentsConfig }),
      board: options.board.as(REGISTRY_PROFILE, { can: `${REGISTRY_CHANNEL}=read,post,label` }),
      log: (entry) => logs.push(entry),
    }),
  );
  const gateway = toNodeHandler(
    createBoardGatewayHandler({
      config: () => ({ ...config }),
      board: options.board,
      log: (entry) => logs.push(entry),
      ...(options.now ? { now: options.now } : {}),
    }),
  );
  const github = options.repositoryAccess ? await startGitHubDouble() : undefined;
  const access =
    options.repositoryAccess && github
      ? toNodeHandler(
          createRepositoryAccessHandler({
            config: () => ({
              webhookSecret: WEBHOOK_SECRET,
              appId: github.appId,
              privateKey: github.privateKey,
              allowedRepositories: options.repositoryAccess?.allowedRepositories ?? [],
              boardChannel,
              githubApiUrl: github.url,
              ...(config.agentAdminSecret ? { agentAdminSecret: config.agentAdminSecret } : {}),
            }),
            board: options.repositoryAccess.board,
            log: () => {},
            ...(options.now ? { now: options.now } : {}),
          }),
        )
      : undefined;
  const server: Server = createServer((req, res) => {
    if ((req.url ?? "").startsWith(AGENTS_PATH)) {
      void agents(req, res);
      return;
    }
    if (access && (req.url ?? "").startsWith(`/${REPOSITORY_ACCESS_PATH}`)) {
      void access(req, res);
      return;
    }
    void gateway(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/api/board-gateway`,
    agentsUrl: `${origin}${AGENTS_PATH}`,
    agents: agentsConfig,
    config,
    logs,
    ...(github ? { repositoryAccess: { url: `${origin}/${REPOSITORY_ACCESS_PATH}`, github } } : {}),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await github?.close();
    },
  };
}

const REPOSITORY_ACCESS_PATH = "api/github/repository-access";
const AGENTS_PATH = "/api/agents";
