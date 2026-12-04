import { AGENT_ROLES } from "@access-guild/contracts/agent-pairing";
import type { Command } from "@commander-js/extra-typings";
import {
  agentsTable,
  createPairingCode,
  DEFAULT_ADMIN_SECRET_FILE,
  listAgents,
  readAdminSecret,
  registryBearer,
  revokeAgent,
  rotateThisMachineKey,
  settleInterruptedRotation,
} from "../machine/pairing.ts";
import { bridgeOrigin } from "../machine/state.ts";
import { anyAgentRunning, ENV_FILE, settings } from "./context.ts";
import { adminSecretFileOption, agentRoles, bridgeUrlOption, machineName } from "./options.ts";

export function addPairingCommands(program: Command): void {
  const pair = program
    .command("pair")
    .summary("make a pairing code, or rotate this machine's key")
    .description(
      "Pair machines with the bridge: make a pairing code, or rotate this machine's key.",
    );

  pair
    .command("create")
    .summary("make a one-use pairing code for a machine")
    .description(
      "On a trusted machine: makes a one-use pairing code for MACHINE, valid for 10 minutes, with your copy of the bridge's AGENT_ADMIN_SECRET (mode 600). Prints only the code; type it into `pnpm factory setup --name MACHINE` on that machine.",
    )
    .requiredOption("--name <machine>", "the machine's name in the agent registry", machineName)
    .requiredOption(
      "--agents <roles>",
      `the machine's roles, comma-separated: ${AGENT_ROLES.join(", ")}`,
      agentRoles,
    )
    .addOption(adminSecretFileOption())
    .addOption(bridgeUrlOption())
    .action(async (options) => {
      const adminSecret = readAdminSecret(options.adminSecretFile ?? DEFAULT_ADMIN_SECRET_FILE);
      const { code, expiresAt } = await createPairingCode({
        bridgeUrl: bridgeOrigin(ENV_FILE, options.url),
        adminSecret,
        name: options.name,
        roles: options.agents,
      });
      console.log(`Pairing code for ${options.name} as ${options.agents.join(", ")}: ${code}`);
      console.log(`Valid once, until ${expiresAt}.`);
      console.log(
        `On the machine, run \`pnpm factory setup --name ${options.name}\` and type the code when asked.`,
      );
    });

  pair
    .command("rotate")
    .summary("replace this machine's agent key")
    .description(
      "Replaces this machine's agent key: the current key signs the new public key, the bridge ends the old key and records the new one. Restart the agents afterwards (`pnpm factory down && pnpm factory up`).",
    )
    .addOption(bridgeUrlOption())
    .action(async (options) => {
      const bridgeUrl = bridgeOrigin(ENV_FILE, options.url);
      const stateDir = settings().FACTORY_STATE_DIR;
      const settled = await settleInterruptedRotation({ bridgeUrl, stateDir });
      if (settled.kind === "adopted") {
        console.log(
          `The earlier rotation went through: this machine now uses key ${settled.fingerprint}. Restart the agents so they read it: \`pnpm factory down && pnpm factory up\`.`,
        );
        return;
      }
      if (settled.kind === "discarded") console.log(`Discarded the staged key: ${settled.reason}.`);
      const { agent, previous } = await rotateThisMachineKey({ bridgeUrl, stateDir });
      console.log(
        `Rotated ${agent.name}: key ${previous} is ended, key ${agent.fingerprint} is paired as ${agent.roles.join(", ")}.`,
      );
      console.log(
        anyAgentRunning()
          ? "Restart the agents so they read the new key: `pnpm factory down && pnpm factory up`."
          : "The agents use the new key at their next `pnpm factory up`.",
      );
    });

  const agents = program
    .command("agents")
    .summary("list the bridge's agent registry")
    .description(
      "Lists the bridge's agent registry: each machine's name, roles, key fingerprint, status, pairing time and last session. Uses the admin secret file when there is one, else this machine's own session.",
    )
    .option("--json", "print JSON")
    .addOption(adminSecretFileOption())
    .addOption(bridgeUrlOption())
    .action(async (options) => {
      const bridgeUrl = bridgeOrigin(ENV_FILE, options.url);
      const bearer = await registryBearer({
        bridgeUrl,
        adminSecretFile: options.adminSecretFile,
        defaultAdminSecretFile: DEFAULT_ADMIN_SECRET_FILE,
        machine: settings,
      });
      const registry = await listAgents({ bridgeUrl, bearer });
      console.log(
        options.json ? JSON.stringify({ agents: registry }, null, 2) : agentsTable(registry),
      );
    });

  agents
    .command("revoke")
    .summary("end every active key of a machine")
    .description(
      "Ends every active key of MACHINE in the registry, with the admin secret. Its session tokens stop working when they expire, within 15 minutes.",
    )
    .argument("<machine>", "the machine's name in the agent registry", machineName)
    .addOption(adminSecretFileOption())
    .addOption(bridgeUrlOption())
    .action(async (name, options) => {
      const bridgeUrl = bridgeOrigin(ENV_FILE, options.url);
      const adminSecret = readAdminSecret(options.adminSecretFile ?? DEFAULT_ADMIN_SECRET_FILE);
      const { revoked } = await revokeAgent({ bridgeUrl, adminSecret, name });
      console.log(
        `Revoked ${name}: key ${revoked.join(", ")}. Its session tokens stop working within 15 minutes.`,
      );
    });
}
