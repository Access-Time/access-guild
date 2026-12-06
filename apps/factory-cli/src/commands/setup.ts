import { resolve } from "node:path";
import type { Command } from "@commander-js/extra-typings";
import { whoami } from "../hub/hub-client.ts";
import { dockerProblem, setup } from "../machine/setup.ts";
import { checkSecretAccess, currentHost } from "../machine/state.ts";
import {
  docker,
  ENV_FILE,
  ROOT,
  reportOutcome,
  startAllAgents,
  verifyKeyedAgents,
} from "./context.ts";
import { terminalPrompt } from "./terminal.ts";

export function addSetupCommand(program: Command): void {
  program
    .command("setup")
    .summary("guided setup of this checkout, from nothing to running agents")
    .description(
      "Guided setup of this checkout, from nothing to running agents: checks Node and Docker, bootstraps credentials, checks and sets the model API, points the agents at the hub, asks for each role whether this machine runs it and, if so, its machine key (checked with the hub, kept in the state directory), starts those agents and offers `verify`. Needs the deployed hub and a machine key for each role from its Convex dashboard (docs/setup.md). Skips what is done and asks only what it cannot find; safe to run again. Never prints a secret.",
    )
    .option("--model-api-url <url>", "the OpenAI-compatible model API the agents use")
    .option("--key-file <path>", "the client key the model API issued")
    .option(
      "--hub-url <url>",
      "the hub's deployment URL (https://<deployment>.convex.cloud); also moves the agents to another hub",
    )
    .option("--verify", "run `pnpm factory verify` at the end without asking")
    .option("--no-verify", "skip `pnpm factory verify` at the end")
    .action(async (options) => {
      const ok = await setup(
        {
          ...(options.modelApiUrl ? { modelApiUrl: options.modelApiUrl } : {}),
          ...(options.keyFile ? { keyFile: options.keyFile } : {}),
          ...(options.hubUrl ? { hubUrl: options.hubUrl } : {}),
          ...(options.verify === undefined ? {} : { verify: options.verify }),
        },
        {
          envFile: ENV_FILE,
          stateDir: resolve(ROOT, ".state"),
          host: currentHost(),
          nodeVersion: process.versions.node,
          dockerProblem: () => dockerProblem(docker.versions()),
          fetch,
          whoami,
          checkHost: (current) => {
            checkSecretAccess(current, currentHost());
          },
          start: startAllAgents,
          verify: verifyKeyedAgents,
          prompt: terminalPrompt(),
          say: (line) => console.log(line),
        },
      );
      reportOutcome(ok);
    });
}
