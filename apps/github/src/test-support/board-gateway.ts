import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Board, board } from "@vercel/board";
import { REGISTRY_PROFILE } from "../agent-registry.ts";
import { type AgentsConfig, createAgentsHandler } from "../agents.ts";
import {
  type BoardGatewayBoard,
  type BoardGatewayConfig,
  createBoardGatewayHandler,
} from "../board-gateway.ts";
import { toNodeHandler } from "../node-adapter.ts";
import { createRepositoryAccessHandler, type RepositoryAccessBoard } from "../repository-access.ts";
import { type BridgeBoard, REGISTRY_CHANNEL, startBridgeBoard } from "./bridge-board.ts";
import { WEBHOOK_SECRET } from "./deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./github-double.ts";

/** The bridge project's `REVIEWER_ACCESS_KEY` in the gateway harness: the legacy shared key. */
export const GATEWAY_ACCESS_KEY = "reviewer-access-key-for-gateway-0123456789";
/** The bridge project's `AGENT_ADMIN_SECRET` in the gateway harness. */
export const GATEWAY_ADMIN_SECRET = "agent-admin-secret-for-gateway-0123456789";

/**
 * The Board gateway served over real HTTP in front of a local Board that authenticates the
 * gateway as the bridge's principal. Callers reach Board at `url` with the reviewer access key,
 * as the reviewer reaches the deployed bridge. It proves the gateway's allowlist, identity and
 * narrowing against real Board semantics, never hosted behavior.
 */
export interface BoardGateway {
  /** The gateway's Board API URL: a caller's `BOARD_URL`. */
  url: string;
  /** The bridge's agent pairing routes on the same origin (`<bridge>/api/agents`). */
  agentsUrl: string;
  /** The agent pairing routes' settings, changeable between requests. */
  agents: AgentsConfig;
  /** The board behind the gateway, with every request that reached it. */
  board: BridgeBoard;
  /** The bridge producer (`<bridge principal>+github-bridge`), which admits review tasks. */
  producer: Board;
  /** The gateway's settings, changeable between requests as the project's environment is. */
  config: BoardGatewayConfig;
  /** The gateway's log lines, in order. */
  logs: Record<string, unknown>[];
  close(): Promise<void>;
}

export async function startBoardGateway(channel = "review"): Promise<BoardGateway> {
  const bridgeBoard = await startBridgeBoard(channel);
  // Made while BOARD_URL and BOARD_TOKEN name the bridge, as the deployment's handle is.
  const bridge = board();
  const gateway = await serveBoardGateway({ board: bridge, reviewChannel: channel });

  return {
    url: gateway.url,
    agentsUrl: gateway.agentsUrl,
    agents: gateway.agents,
    board: bridgeBoard,
    producer: bridge.as("github-bridge"),
    config: gateway.config,
    logs: gateway.logs,
    async close() {
      await gateway.close();
      await bridgeBoard.close();
    },
  };
}

/** The Board gateway function served over real HTTP, as the deployed bridge serves it. */
export interface ServedBoardGateway {
  /** The gateway's Board API URL (`<bridge>/api/board-gateway`): a caller's `BOARD_URL`. */
  url: string;
  /**
   * The bridge's agent pairing routes on the same origin (`<bridge>/api/agents`), with
   * `GATEWAY_ADMIN_SECRET` as `AGENT_ADMIN_SECRET`, keeping the registry as the bridge's
   * `registry` profile.
   */
  agentsUrl: string;
  /** The agent pairing routes' settings, changeable between requests. */
  agents: AgentsConfig;
  /** The gateway's settings, changeable between requests as the project's environment is. */
  config: BoardGatewayConfig;
  /** The gateway's log lines, in order. */
  logs: Record<string, unknown>[];
  /**
   * With `repositoryAccess`: the bridge's repository-access route on the same origin
   * (`<bridge>/api/github/repository-access`), backed by a GitHub double.
   */
  repositoryAccess?: { url: string; github: GitHubDouble };
  close(): Promise<void>;
}

/**
 * Serves the Board gateway in front of `board`, the bridge deployment's own Board handle, with
 * `GATEWAY_ADMIN_SECRET` as its `AGENT_ADMIN_SECRET` and `GATEWAY_ACCESS_KEY` as the legacy
 * `REVIEWER_ACCESS_KEY`, and the agent pairing routes beside it. Callers in other packages (the reviewer's
 * harness) put it between their Board client and a local Board. With `repositoryAccess`, the
 * bridge's repository-access route is served beside it on the same origin, as one deployment
 * serves both, reading review tasks through the bridge producer's handle; it grants
 * `allowedRepositories` from a GitHub double.
 */
export async function serveBoardGateway(options: {
  board: BoardGatewayBoard;
  reviewChannel?: string;
  repositoryAccess?: { board: RepositoryAccessBoard; allowedRepositories: readonly string[] };
}): Promise<ServedBoardGateway> {
  const reviewChannel = options.reviewChannel ?? "review";
  const config: BoardGatewayConfig = {
    reviewChannel,
    reviewerAccessKey: GATEWAY_ACCESS_KEY,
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
              reviewChannel,
              githubApiUrl: github.url,
              // The bridge checks agents alike on both routes.
              ...(config.reviewerAccessKey ? { reviewerAccessKey: config.reviewerAccessKey } : {}),
              ...(config.agentAdminSecret ? { agentAdminSecret: config.agentAdminSecret } : {}),
            }),
            board: options.repositoryAccess.board,
            log: () => {},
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
