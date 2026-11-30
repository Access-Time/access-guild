import { createBoardGatewayHandler } from "./board-gateway.ts";
import { boardGatewayConfigFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { gatewayBoard } from "./vercel-board.ts";

/**
 * `GET|POST /api/board-gateway/…`: the Board gateway. The reviewer's allowlisted task work, authenticated
 * with `REVIEWER_ACCESS_KEY`, forwarded to Board with the deployment's OIDC credential as the
 * `reviewer` profile, narrowed to the review channel.
 */
export default toNodeHandler(
  createBoardGatewayHandler({
    config: () => boardGatewayConfigFromEnvironment(),
    board: gatewayBoard,
  }),
);
