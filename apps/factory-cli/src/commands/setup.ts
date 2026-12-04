import { hostname } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "@commander-js/extra-typings";
import { AGENTS } from "../machine/agents.ts";
import { DEFAULT_ADMIN_SECRET_FILE } from "../machine/pairing.ts";
import { dockerProblem, linkedProjectId, type SetupPrompt, setup } from "../machine/setup.ts";
import { checkSecretAccess, currentHost } from "../machine/state.ts";
import { verify } from "../verify/verify.ts";
import { docker, ENV_FILE, ROOT, reportOutcome, settings, startAllAgents } from "./context.ts";
import { adminSecretFileOption, machineName } from "./options.ts";

export function addSetupCommand(program: Command): void {
  program
    .command("setup")
    .summary("guided setup of this checkout, from nothing to running agents")
    .description(
      "Guided setup of this checkout, from nothing to running agents: checks Node and Docker, bootstraps credentials, checks and sets the model API, points the agents at the bridge, pairs this machine with the bridge (a new agent key, kept in the state directory, and a pairing code from `pair create`; with your admin secret file here, setup makes the code itself), proves the bridge's Board gateway accepts it, starts the agents and offers `verify`. Needs the GitHub App and the bridge's Vercel project (docs/setup.md). Skips what is done and asks only what it cannot find; safe to run again. Never prints a secret.",
    )
    .option("--model-api-url <url>", "the OpenAI-compatible model API the agents use")
    .option("--key-file <path>", "the client key the model API issued")
    .option("--bridge-url <url>", "the bridge to point the agents at; also moves them to another")
    .option("--project-id <id>", "the bridge's Vercel project id")
    .option("--name <machine>", "this machine's name in the bridge's agent registry", machineName)
    .option(
      "--pairing-code <code>",
      "a code from `pair create`; type it at the prompt instead, to keep it out of shell history",
    )
    .addOption(adminSecretFileOption())
    .option("--verify", "run `pnpm factory verify` at the end without asking")
    .option("--no-verify", "skip `pnpm factory verify` at the end")
    .action(async (options) => {
      const ok = await setup(
        {
          ...(options.modelApiUrl ? { modelApiUrl: options.modelApiUrl } : {}),
          ...(options.keyFile ? { keyFile: options.keyFile } : {}),
          ...(options.bridgeUrl ? { bridgeUrl: options.bridgeUrl } : {}),
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.name ? { name: options.name } : {}),
          ...(options.pairingCode ? { pairingCode: options.pairingCode } : {}),
          ...(options.adminSecretFile ? { adminSecretFile: options.adminSecretFile } : {}),
          ...(options.verify === undefined ? {} : { verify: options.verify }),
        },
        {
          envFile: ENV_FILE,
          stateDir: resolve(ROOT, ".state"),
          host: currentHost(),
          nodeVersion: process.versions.node,
          dockerProblem: () => dockerProblem(docker.versions()),
          linkedProjectId: () => linkedProjectId(ROOT),
          fetch,
          hostname,
          adminSecretFile: DEFAULT_ADMIN_SECRET_FILE,
          checkHost: (current) => {
            checkSecretAccess(current, currentHost());
          },
          start: startAllAgents,
          verify: () => verify(docker, settings(), { agents: AGENTS, say: console.log }),
          prompt: terminalPrompt(),
          say: (line) => console.log(line),
        },
      );
      reportOutcome(ok);
    });
}

function terminalPrompt(): SetupPrompt {
  const interactive = process.stdin.isTTY === true;
  const line = async (question: string) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await terminal.question(`${question} `)).trim();
    } finally {
      terminal.close();
    }
  };
  return {
    async ask(question, { fallback, flag } = {}) {
      if (!interactive) {
        if (fallback !== undefined) return fallback;
        throw new Error(`${question} No terminal to ask on; pass ${flag ?? "the value"}.`);
      }
      return (await line(question)) || fallback || "";
    },
    async confirm(question) {
      if (!interactive) return false;
      return /^(y|yes)?$/i.test(await line(`${question} [Y/n]`));
    },
  };
}
