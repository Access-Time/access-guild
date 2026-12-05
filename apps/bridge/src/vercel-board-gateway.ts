import { createBoardGatewayHandler } from "./board-gateway.ts";
import { boardGatewayConfigFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { gatewayBoard } from "./vercel-board.ts";

export default toNodeHandler(
  createBoardGatewayHandler({
    config: () => boardGatewayConfigFromEnvironment(),
    board: gatewayBoard,
  }),
);
