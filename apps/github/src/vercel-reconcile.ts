import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { createReconcileHandler } from "./reconcile.ts";
import { reviewTasks } from "./vercel-board.ts";

/**
 * `GET|POST /api/github/reconcile`: reconciliation of enabled repositories' open PRs, invoked
 * by the production deployment's cron and by the operator, both with `CRON_SECRET`.
 */
export default toNodeHandler(
  createReconcileHandler({ config: () => configFromEnvironment(), board: reviewTasks }),
);
