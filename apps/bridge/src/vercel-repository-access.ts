import { configFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { createRepositoryAccessHandler } from "./repository-access.ts";
import { reviewTaskReader } from "./vercel-board.ts";

export default toNodeHandler(
  createRepositoryAccessHandler({ config: () => configFromEnvironment(), board: reviewTaskReader }),
);
