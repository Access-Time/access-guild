import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { createRepositoryAccessHandler } from "./repository-access.ts";
import { reviewTaskReader } from "./vercel-board.ts";

/**
 * `POST /api/github/repository-access`: a short-lived, read-only, single-repository GitHub
 * capability for the review task the reviewer holds, authenticated with a session token.
 */
export default toNodeHandler(
  createRepositoryAccessHandler({ config: () => configFromEnvironment(), board: reviewTaskReader }),
);
