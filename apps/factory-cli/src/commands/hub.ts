import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { type Command, Option } from "@commander-js/extra-typings";
import { whoami } from "../hub/hub-client.ts";
import {
  type ConvexCli,
  DEFAULT_DEPLOY_KEY_FILE,
  deployHub,
  setHubEnvironment,
} from "../hub/hub-operations.ts";
import { storeMachineKey } from "../machine/machine-key.ts";
import { hubUrlFromThisMachine } from "../machine/state.ts";
import { anyAgentRunning, ROOT, reportOutcome, settings } from "./context.ts";
import { agentRole } from "./options.ts";
import { readSecret } from "./terminal.ts";

const HUB_DIR = resolve(ROOT, "apps/hub");

function convexCli(): ConvexCli {
  const packageJson = createRequire(join(HUB_DIR, "package.json")).resolve("convex/package.json");
  return { script: join(dirname(packageJson), "bin/main.js"), cwd: HUB_DIR };
}

const deployKeyFileOption = () =>
  new Option(
    "--deploy-key-file <path>",
    "the hub's Convex deploy key (mode 600); default: ~/.access-guild/convex-deploy-key",
  );

export function addHubCommands(program: Command): void {
  program
    .command("machine-key")
    .summary("store this machine's machine key for one agent role")
    .description(
      "Reads the role's machine key (agm_…, made in the hub's Convex dashboard) from standard input without echo and stores it as <state dir>/<role>/machine-key with mode 0400, by an atomic replace. When HUB_URL is set, it first checks the key with the hub's whoami and that the role matches. Never prints the key. Restart the agents afterwards (`pnpm factory up`).",
    )
    .argument("<role>", "the agent role this key is for", agentRole)
    .action(async (role) => {
      const current = settings();
      const key = await readSecret(`The ${role} machine key (not shown):`);
      const hub = current.HUB_URL
        ? { url: hubUrlFromThisMachine(current.HUB_URL), whoami }
        : undefined;
      const stored = await storeMachineKey({
        stateDir: current.FACTORY_STATE_DIR,
        role,
        key,
        ...(hub ? { hub } : {}),
      });
      console.log(
        `Stored the ${role} machine key${stored.machine ? ` of ${stored.machine}` : ""} in ${stored.path} (value not shown).`,
      );
      if (!hub)
        console.log("HUB_URL is not set, so the hub did not check it: run `pnpm factory setup`.");
      console.log(
        anyAgentRunning()
          ? "Restart the agents so they read it: `pnpm factory down && pnpm factory up`."
          : "Next: `pnpm factory up`.",
      );
    });

  program
    .command("hub-deploy")
    .summary("deploy the hub's functions with the pinned Convex CLI")
    .description(
      "Runs the pinned Convex CLI's deploy in apps/hub. The deploy key goes only into the child's CONVEX_DEPLOY_KEY and is never printed. Run it only when you mean to deploy the hub.",
    )
    .addOption(deployKeyFileOption())
    .action(async (options) => {
      reportOutcome(
        await deployHub(
          { deployKeyFile: options.deployKeyFile ?? DEFAULT_DEPLOY_KEY_FILE },
          { convex: convexCli(), env: process.env, say: console.log },
        ),
      );
    });

  program
    .command("hub-env")
    .summary("set the hub's GitHub App environment variables")
    .description(
      "Sets the hub's environment variables (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, GITHUB_ALLOWED_REPOSITORIES and, when given, GITHUB_API_URL) with the pinned Convex CLI. Each value goes to the child on standard input; the deploy key only in its CONVEX_DEPLOY_KEY. Never prints a secret. Run it only when you mean to change the hub.",
    )
    .requiredOption("--app-id <id>", "the GitHub App's numeric id")
    .requiredOption("--private-key-file <path>", "the GitHub App's private key (PEM, mode 600)")
    .requiredOption("--webhook-secret-file <path>", "the GitHub App's webhook secret (mode 600)")
    .requiredOption(
      "--allowed-repositories <list>",
      "the repositories the hub works on, as owner/name, comma-separated",
    )
    .option("--github-api-url <url>", "the GitHub API URL; default: https://api.github.com")
    .addOption(deployKeyFileOption())
    .action(async (options) => {
      reportOutcome(
        await setHubEnvironment(
          {
            appId: options.appId,
            privateKeyFile: options.privateKeyFile,
            webhookSecretFile: options.webhookSecretFile,
            allowedRepositories: options.allowedRepositories,
            ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
            deployKeyFile: options.deployKeyFile ?? DEFAULT_DEPLOY_KEY_FILE,
          },
          { convex: convexCli(), env: process.env, say: console.log },
        ),
      );
    });
}
