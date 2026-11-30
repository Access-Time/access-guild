import { type Board, board } from "@vercel/board";
import { BridgeConfigError } from "./admission.ts";
import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { PUBLISHER_PROFILE } from "./publication.ts";
import { createPublicationRecoveryHandler } from "./publication-recovery.ts";
import { reviewTasks } from "./vercel-board.ts";

let publisher: Board | undefined;

/**
 * `GET|POST /api/github/publication-recovery`: publication recovery, invoked by the production
 * deployment's cron and by the operator, both with `CRON_SECRET`. It writes as the publication
 * watcher's own actor (the deployment's `github-publisher` profile), so its records and the
 * watcher's are one history and never wake the watcher.
 */
export default toNodeHandler(async (request) => {
  const channel = process.env.BOARD_REVIEW_CHANNEL?.trim();
  return createPublicationRecoveryHandler({
    // A missing channel is reported by the configuration check, before Board is touched.
    channel: channel ?? "",
    config: () => {
      const config = configFromEnvironment();
      if (!channel) throw new BridgeConfigError("BOARD_REVIEW_CHANNEL is not set");
      return config;
    },
    producerActor: async () => (await reviewTasks.me()).actor,
    publisher: () => {
      publisher ??= board(
        process.env.BOARD_NAME?.trim()
          ? { name: process.env.BOARD_NAME.trim(), ensure: false }
          : {},
      ).as(PUBLISHER_PROFILE);
      return publisher;
    },
  })(request);
});
