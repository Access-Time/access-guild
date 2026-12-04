import { Command, CommanderError } from "@commander-js/extra-typings";
import { addBoardCommands } from "./commands/board.ts";
import { EXIT_CODE } from "./commands/context.ts";
import { addPairingCommands } from "./commands/pairing.ts";
import { addRuntimeCommands } from "./commands/runtime.ts";
import { addSetupCommand } from "./commands/setup.ts";

const program = new Command("pnpm factory")
  .description("Set up and run the factory's agents on this machine.")
  .exitOverride()
  .enablePositionalOptions()
  .showHelpAfterError("(add --help for usage)");

addSetupCommand(program);
addRuntimeCommands(program);
addBoardCommands(program);
addPairingCommands(program);

try {
  await program.parseAsync(process.argv.slice(2), { from: "user" });
  process.exit();
} catch (error) {
  if (error instanceof CommanderError) {
    const helpWasAsked = error.exitCode === 0;
    process.exit(helpWasAsked ? EXIT_CODE.passed : EXIT_CODE.usageError);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(EXIT_CODE.failed);
}
