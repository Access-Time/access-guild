import { join, resolve } from "node:path";
import type { Command } from "@commander-js/extra-typings";
import { AGENTS, agentOf } from "../machine/agents.ts";
import {
  agentModel,
  bootstrapState,
  checkSecretAccess,
  configureModelApi,
  currentHost,
  MODEL_KEY_FILE,
  readComposeSettings,
} from "../machine/state.ts";
import { agentUrl, observeAgent, runningModel } from "../runtime/agent-container.ts";
import { pauseAgents, resumeAgents } from "../runtime/agent-control.ts";
import {
  controlReport,
  controlSucceeded,
  lifecycleReport,
  modelReport,
} from "../runtime/agent-report.ts";
import { EveClient } from "../runtime/eve-client.ts";
import { verify } from "../verify/verify.ts";
import { docker, ENV_FILE, ROOT, reportOutcome, settings, startAllAgents } from "./context.ts";
import { agentRole, perAgentValue, secondsOption } from "./options.ts";

export function addRuntimeCommands(program: Command): void {
  program
    .command("bootstrap")
    .summary("provision local credentials and Compose settings")
    .description("Provision local credentials and Compose settings (idempotent).")
    .option("--model <role=id>", "the model an agent uses; repeat for each agent", perAgentValue)
    .option("--port <role=n>", "an agent's local port; repeat for each agent", perAgentValue)
    .option("--state-dir <dir>", "where credentials live; default: .state")
    .action((options) => {
      const previous = readComposeSettings(ENV_FILE);
      const result = bootstrapState({
        stateDir: resolve(
          options.stateDir ?? previous.FACTORY_STATE_DIR ?? resolve(ROOT, ".state"),
        ),
        envFile: ENV_FILE,
        ...(options.model ? { models: options.model } : {}),
        ...(options.port ? { ports: options.port } : {}),
      });
      checkSecretAccess(result.settings, currentHost());
      console.log(
        `${result.created ? "Created" : "Kept existing"} credentials in ${result.stateDir} (values not shown).`,
      );
      console.log(`Settings written to ${result.envFile}.`);
      console.log(
        result.settings.MODEL_API_URL
          ? "Next: `pnpm factory up`, then `pnpm factory verify`."
          : "Next: `pnpm factory model-api --url <model API URL> --key-file <client key file>`.",
      );
    });

  program
    .command("model-api")
    .summary("point the agents at an OpenAI-compatible model API")
    .description(
      "Points the agents at an OpenAI-compatible model API that runs outside this project and copies the client key it issued into the state directory. Use https:// for a remote model API. Plain http:// is accepted only for a model API on the same machine (http://host.docker.internal:<port>/...). The key is never printed.",
    )
    .requiredOption("--url <url>", "the model API's base URL")
    .requiredOption("--key-file <path>", "the client key the model API issued")
    .action((options) => {
      const result = configureModelApi({
        envFile: ENV_FILE,
        url: options.url,
        keyFile: resolve(options.keyFile),
      });
      const current = settings();
      checkSecretAccess(current, currentHost());
      console.log(`Model API: ${result.url}.`);
      console.log(
        `Client key copied to ${join(current.FACTORY_STATE_DIR, MODEL_KEY_FILE)} (value not shown).`,
      );
      console.log("Next: `pnpm factory up`, then `pnpm factory verify`.");
    });

  program
    .command("up")
    .summary("build and start the agents")
    .description(
      "Build and start every agent, wait until each is ready. Needs `pnpm factory setup` (or `model-api` and a paired machine) first.",
    )
    .action(async () => {
      reportOutcome(await startAllAgents());
    });

  program
    .command("status")
    .summary("show service state and each agent's health")
    .description("Show service state and each agent's health.")
    .action(async () => {
      const current = settings();
      console.log(docker.compose.statusTable());
      for (const agent of AGENTS) {
        const health = await new EveClient(agentUrl(current, agent), undefined).health();
        const lifecycle = lifecycleReport(observeAgent(docker, agent));
        const model = modelReport(agentModel(current, agent), runningModel(docker, agent));
        console.log(`${agent.role} health: ${health ?? "unreachable"}; ${lifecycle}; ${model}`);
      }
    });

  program
    .command("pause")
    .summary("stop agents from claiming new work")
    .description(
      "Pauses agents: each finishes the task it holds, then claims nothing more. The pause is kept across restarts and reboots until `pnpm factory resume`, so an update can be built, started and verified before it takes real work.",
    )
    .option("--agent <role>", "pause only this agent", agentRole)
    .option("--now", "release the held task at once instead of finishing it")
    .addOption(
      secondsOption("--wait <seconds>", "how long to wait for the held task to finish", 1500),
    )
    .action(async (options) => {
      const outcomes = await pauseAgents(
        docker,
        settings().FACTORY_STATE_DIR,
        options.agent ? [agentOf(options.agent)] : AGENTS,
        { release: options.now === true, timeoutMs: options.wait * 1000 },
      );
      for (const outcome of outcomes) console.log(controlReport(outcome, "pause"));
      reportOutcome(controlSucceeded(outcomes));
    });

  program
    .command("resume")
    .summary("let paused agents claim work again")
    .description(
      "Resumes agents: each runs its startup checks again, then claims work. An agent that is still finishing its held task resumes when it is done. A blocked agent reports why.",
    )
    .option("--agent <role>", "resume only this agent", agentRole)
    .action(async (options) => {
      const outcomes = await resumeAgents(
        docker,
        settings().FACTORY_STATE_DIR,
        options.agent ? [agentOf(options.agent)] : AGENTS,
      );
      for (const outcome of outcomes) console.log(controlReport(outcome, "resume"));
      reportOutcome(controlSucceeded(outcomes));
    });

  program
    .command("down")
    .summary("stop the services")
    .description("Stop services. Never removes volumes or credentials.")
    .action(async () => {
      settings();
      await docker.compose.down();
    });

  program
    .command("verify")
    .summary("check that each running agent works on this machine")
    .description(
      "Checks this machine's setup for each running agent: the image matches the selected model, the lifecycle is not blocked, the model API refuses bad keys and serves the selected model to this machine's key, and one authenticated Eve turn runs through it. Checks of the code itself are tests, not part of this command.",
    )
    .option("--agent <role>", "check only this agent", agentRole)
    .action(async (options) => {
      const ok = await verify(docker, settings(), {
        agents: options.agent ? [agentOf(options.agent)] : AGENTS,
        say: console.log,
      });
      reportOutcome(ok);
    });
}
