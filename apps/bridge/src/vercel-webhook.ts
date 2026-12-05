import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { reviewTasks } from "./vercel-board.ts";
import { createWebhookHandler } from "./webhook.ts";

export default toNodeHandler(
  createWebhookHandler({ config: () => configFromEnvironment(), board: reviewTasks }),
);
