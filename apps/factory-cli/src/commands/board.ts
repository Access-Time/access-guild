import { type Command, Option } from "@commander-js/extra-typings";
import { configureBoard } from "../machine/state.ts";
import { ENV_FILE } from "./context.ts";
import { channelOption } from "./options.ts";

export function addBoardCommands(program: Command): void {
  program
    .command("board-setup")
    .summary("point the agents' Board workers at the review channel and its trusted producer")
    .description(
      "Points the agents' Board workers at the review channel and the bridge producer actor they trust (<PRINCIPAL>+bridge, PRINCIPAL being the bridge's production principal). Non-secret settings only: the agents reach Board through the bridge's Board gateway as a paired machine. Run `pnpm factory up` afterwards.",
    )
    .requiredOption("--producer <principal>", "the bridge's production principal")
    .addOption(channelOption())
    .addOption(new Option("--token-file <path>").hideHelp())
    .addOption(new Option("--vercel-login").hideHelp())
    .addOption(new Option("--team <slug>").hideHelp())
    .addOption(new Option("--board-name <name>").hideHelp())
    .action((options) => {
      if (options.tokenFile || options.vercelLogin) {
        throw new Error(
          "board-setup no longer takes a Board credential (--token-file, --vercel-login): the agents reach Board through the bridge's Board gateway as a paired machine (`pnpm factory setup`).",
        );
      }
      if (options.team || options.boardName) {
        throw new Error(
          "board-setup no longer takes --team or --board-name: the bridge's Board gateway fixes the board the agents work on.",
        );
      }
      const { trustedProducer } = configureBoard({
        envFile: ENV_FILE,
        channel: options.channel,
        producer: options.producer,
      });
      console.log(
        `Review channel ${options.channel}; the agents trust tasks by ${trustedProducer} only. Next: \`pnpm factory up\`.`,
      );
    });
}
