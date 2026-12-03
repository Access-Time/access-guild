import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { reviewTasks } from "./vercel-board.ts";
import { createWebhookHandler } from "./webhook.ts";

/** `POST /api/github/webhook`: GitHub App webhook deliveries. */
export default toNodeHandler(
  createWebhookHandler({ config: () => configFromEnvironment(), board: reviewTasks }),
);
