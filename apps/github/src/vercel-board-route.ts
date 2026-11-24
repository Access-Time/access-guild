import { type Board, board } from "@vercel/board";
import { BridgeConfigError } from "./admission.ts";
import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { PUBLISHER_PROFILE, publicationWatcher } from "./publication.ts";
import { BOARD_ROUTE_BASE, PRODUCER_PROFILE } from "./vercel-board.ts";

let team: Board | undefined;
let inUse: Promise<unknown> | undefined;

/**
 * The bridge deployment's Board route, `/api/board/*`: the only thing it serves is what Vercel's
 * Board API sends this deployment, the wake-ups that run the publication watcher
 * (`POST /api/board/wake`), and `POST /api/board/watchers`, which registers the watcher. A
 * wake-up carries nothing: the board pulls what matched with the deployment's own OIDC
 * credentials, so a forged wake-up costs one pull that finds nothing. Made on first request,
 * so a missing setting answers 500 naming it instead of failing the function's start.
 */
function bridgeBoard(): Board {
  if (team) return team;
  const channel = process.env.BOARD_REVIEW_CHANNEL?.trim();
  if (!channel) throw new BridgeConfigError("BOARD_REVIEW_CHANNEL is not set");
  const name = process.env.BOARD_NAME?.trim();
  // The operator pauses wake-ups to prove that scheduled publication recovery alone delivers
  // (`publication-verify --recovery`); registering then leaves no watcher on Board.
  const paused = process.env.BOARD_PUBLICATION_WATCHER?.trim() === "paused";
  const made: Board = board({
    ...(name ? { name, ensure: false } : {}),
    basePath: BOARD_ROUTE_BASE,
    watch: paused
      ? {}
      : {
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
    // A first handle call puts the board in use, which registers the watcher (on Vercel) or
    // starts it as a tail (with BOARD_URL), whichever path the first request asked for.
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
