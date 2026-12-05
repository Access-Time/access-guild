import { type Board, board } from "@vercel/board";
import { BridgeConfigError } from "./admission.ts";
import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { PUBLISHER_PROFILE, publicationWatcher } from "./publication-watcher.ts";
import { BOARD_ROUTE_BASE, PRODUCER_PROFILE } from "./vercel-board.ts";

let team: Board | undefined;
let inUse: Promise<unknown> | undefined;

function bridgeBoard(): Board {
  if (team) return team;
  const channel = process.env.BOARD_CHANNEL?.trim();
  if (!channel) throw new BridgeConfigError("BOARD_CHANNEL is not set");
  const name = process.env.BOARD_NAME?.trim();
  const made: Board = board({
    ...(name ? { name, ensure: false } : {}),
    basePath: BOARD_ROUTE_BASE,
    watch: {
      [PUBLISHER_PROFILE]: publicationWatcher({
        channel,
        config: () => configFromEnvironment(),
        producerActor: async () =>
          (await made.as(process.env.BOARD_PRODUCER_PROFILE?.trim() || PRODUCER_PROFILE).me())
            .actor,
      }),
    },
  });
  team = made;
  return made;
}

export default toNodeHandler(async (request) => {
  try {
    const handle = bridgeBoard();
    inUse ??= handle.me().catch((error: unknown) => {
      inUse = undefined;
      throw error;
    });
    await inUse;
    return await handle.fetch(request);
  } catch (error) {
    if (error instanceof BridgeConfigError) {
      console.error(
        JSON.stringify({ event: "board-route", outcome: "failed", reason: error.message }),
      );
      return Response.json(
        { outcome: "failed", reason: `bridge misconfigured: ${error.message}` },
        { status: 500 },
      );
    }
    throw error;
  }
});
