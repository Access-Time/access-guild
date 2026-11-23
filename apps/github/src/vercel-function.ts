import { type Board, board } from "@vercel/board";
import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { createWebhookHandler, type ReviewTaskBoard } from "./webhook.ts";

/** Default producer profile: the bridge deployment writes review tasks as `<project principal>+github-bridge`. */
const DEFAULT_PRODUCER_PROFILE = "github-bridge";

let producer: Board | undefined;

/**
 * The bridge deployment's Board handle. On Vercel it authenticates with the deployment's OIDC
 * token as its project, so no Board credential is stored; `BOARD_NAME` picks a named team board.
 */
function producerBoard(): Board {
  producer ??= board(
    process.env.BOARD_NAME?.trim() ? { name: process.env.BOARD_NAME.trim(), ensure: false } : {},
  ).as(process.env.BOARD_PRODUCER_PROFILE?.trim() || DEFAULT_PRODUCER_PROFILE);
  return producer;
}

const reviewTasks: ReviewTaskBoard = {
  tasks: { create: (channel, input) => producerBoard().tasks.create(channel, input) },
};

/** `POST /api/github/webhook`: GitHub App webhook deliveries. */
export default toNodeHandler(
  createWebhookHandler({ config: () => configFromEnvironment(), board: reviewTasks }),
);
