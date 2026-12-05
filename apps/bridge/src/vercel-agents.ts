import { createAgentsHandler } from "./agents.ts";
import { agentsConfigFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { registryBoard } from "./vercel-board.ts";

export default toNodeHandler(
  createAgentsHandler({ config: () => agentsConfigFromEnvironment(), board: registryBoard }),
);
