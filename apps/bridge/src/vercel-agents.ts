import { createAgentsHandler } from "./agents.ts";
import { agentsConfigFromEnvironment } from "./config.ts";
import { toNodeHandler } from "./node-adapter.ts";
import { registryBoard } from "./vercel-board.ts";

/**
 * `GET|POST /api/agents/…`: agent pairing. Pairing codes and revocation with `AGENT_ADMIN_SECRET`,
 * pairing with a code, session tokens and key rotation with a paired key's signature; the
 * registry is the bridge's own records on Board, written as `<bridge principal>+registry`.
 */
export default toNodeHandler(
  createAgentsHandler({ config: () => agentsConfigFromEnvironment(), board: registryBoard }),
);
