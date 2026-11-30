import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Board, board } from "@vercel/board";
import { type BoardGatewayConfig, createBoardGatewayHandler } from "../board-gateway.ts";
import { toNodeHandler } from "../node-adapter.ts";
import { type BridgeBoard, startBridgeBoard } from "./bridge-board.ts";

/** The bridge project's `REVIEWER_ACCESS_KEY` in the gateway harness. */
export const GATEWAY_ACCESS_KEY = "reviewer-access-key-for-gateway-0123456789";

/**
 * The Board gateway served over real HTTP in front of a local Board that authenticates the
 * gateway as the bridge's principal. Callers reach Board at `url` with the reviewer access key,
 * as the reviewer reaches the deployed bridge. It proves the gateway's allowlist, identity and
 * narrowing against real Board semantics, never hosted behavior.
 */
export interface BoardGateway {
  /** The gateway's Board API URL: a caller's `BOARD_URL`. */
  url: string;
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
  const config: BoardGatewayConfig = {
    reviewChannel: channel,
    reviewerAccessKey: GATEWAY_ACCESS_KEY,
  };
  const logs: Record<string, unknown>[] = [];
  const handler = createBoardGatewayHandler({
    config: () => ({ ...config }),
    board: bridge,
    log: (entry) => logs.push(entry),
  });
  const server: Server = createServer((req, res) => void toNodeHandler(handler)(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: `${origin}/api/board`,
    board: bridgeBoard,
    producer: bridge.as("github-bridge"),
    config,
    logs,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await bridgeBoard.close();
    },
  };
}
