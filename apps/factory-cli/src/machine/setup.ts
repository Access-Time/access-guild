import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { Versions } from "../docker/client.ts";
import { HubRefusal } from "../hub/hub-client.ts";
import { AGENTS, agentOf } from "./agents.ts";
import { storeMachineKey, type Whoami } from "./machine-key.ts";
import {
  bootstrapState,
  type ComposeSettings,
  configureHub,
  configureModelApi,
  type HostUser,
  hasMachineKey,
  hubUrlFromThisMachine,
  MODEL_KEY_FILE,
  modelApiUrl,
  readComposeSettings,
  SAME_MACHINE_HOST,
} from "./state.ts";

export interface SetupAnswers {
  modelApiUrl?: string;
  keyFile?: string;
  hubUrl?: string;
  verify?: boolean;
}

export interface SetupPrompt {
  ask(question: string, options?: { fallback?: string; flag?: string }): Promise<string>;
  confirm(question: string): Promise<boolean>;
  secret(question: string): Promise<string>;
}

export interface SetupDeps {
  envFile: string;
  stateDir: string;
  host: HostUser;
  nodeVersion: string;
  dockerProblem(): string | undefined;
  fetch: typeof fetch;
  whoami: Whoami;
  checkHost(settings: ComposeSettings): void;
  start(options: { recreate: boolean }): Promise<boolean>;
  verify(): Promise<boolean>;
  prompt: SetupPrompt;
  say(line: string): void;
}

class SetupStop extends Error {}

export function dockerProblem(versions: Versions): string | undefined {
  if (!versions.installed) return "Docker is not installed; install Docker with Compose v2.";
  if (!versions.compose || !/^v?2\./.test(versions.compose)) {
    return "Docker Compose v2 is not available (`docker compose version`); install or update Docker.";
  }
  if (!versions.server) return "Docker is not running; start Docker and run setup again.";
  return undefined;
}

export async function setup(answers: SetupAnswers, deps: SetupDeps): Promise<boolean> {
  try {
    checkPrerequisites(deps);
    const settings = bootstrap(deps);
    await modelApi(answers, deps, settings);
    const hub = await hubStep(answers, deps);
    const { roles, changed } = await machineKeys(deps, settings.FACTORY_STATE_DIR, hub);
    deps.say("\n6. Start the agents");
    if (!(await deps.start({ recreate: changed }))) {
      throw new SetupStop("Not every agent is ready; follow the advice in the lines above.");
    }
    deps.say(`✓ Agents running: ${roles.join(", ")}.`);
    const verify =
      answers.verify ??
      (await deps.prompt.confirm(
        "Run `pnpm factory verify` now? It makes one real model call and checks the runtime.",
      ));
    if (verify) {
      deps.say("\n7. Prove the runtime");
      if (!(await deps.verify())) {
        deps.say("✗ verify failed; see the checks above.");
        return false;
      }
    }
    deps.say(
      "\nSetup done. Open a non-draft PR in an enabled repository: the reviewer puts 👀 on it, then posts one review (an approval for a PASS, a comment otherwise), and the explainer posts one walkthrough comment. Each runs only on a machine that has its machine key.",
    );
    return true;
  } catch (error) {
    if (error instanceof SetupStop) {
      deps.say(`✗ ${error.message}`);
      return false;
    }
    throw error;
  }
}

function checkPrerequisites(deps: SetupDeps): void {
  deps.say("1. Prerequisites");
  const [major, minor] = deps.nodeVersion.split(".").map(Number);
  if (major !== 24) {
    throw new SetupStop(`Node ${deps.nodeVersion} found; the factory needs Node 24.`);
  }
  if (minor === 5) {
    throw new SetupStop(
      "Node 24.5 breaks Board's local backend (`column index out of range`); install a later Node 24 release.",
    );
  }
  const docker = deps.dockerProblem();
  if (docker) throw new SetupStop(docker);
  deps.say(`✓ Node ${deps.nodeVersion}, Docker with Compose v2`);
}

function bootstrap(deps: SetupDeps): ComposeSettings {
  deps.say("\n2. Local credentials");
  const previous = readComposeSettings(deps.envFile);
  const result = bootstrapState({
    stateDir: resolve(previous.FACTORY_STATE_DIR ?? deps.stateDir),
    envFile: deps.envFile,
    host: deps.host,
  });
  deps.checkHost(result.settings);
  deps.say(
    `✓ ${result.created ? "Created" : "Kept"} the agents' credentials in ${result.stateDir} (values not shown)`,
  );
  return result.settings;
}

function urlFromThisMachine(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname === SAME_MACHINE_HOST) parsed.hostname = "127.0.0.1";
  return parsed.toString().replace(/\/+$/, "");
}

async function modelApi(
  answers: SetupAnswers,
  deps: SetupDeps,
  settings: ComposeSettings,
): Promise<void> {
  deps.say("\n3. Model API");
  const keyPath = join(settings.FACTORY_STATE_DIR, MODEL_KEY_FILE);
  const configured = settings.MODEL_API_URL;
  const storedKey = existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "";
  const changed =
    answers.keyFile !== undefined ||
    (answers.modelApiUrl !== undefined && answers.modelApiUrl !== configured);
  if (configured && storedKey && !changed) {
    await checkModelApiRequiresKey(deps, configured, storedKey);
    deps.say(`✓ Model API ${configured} accepts the agents' key`);
    return;
  }
  const url =
    answers.modelApiUrl ??
    (await deps.prompt.ask(
      `Base URL of the OpenAI-compatible model API${configured ? ` [${configured}]` : ""}:`,
      { ...(configured ? { fallback: configured } : {}), flag: "--model-api-url" },
    ));
  if (!url) throw new SetupStop("Setup needs the model API's base URL (--model-api-url).");
  const keyFile = resolve(
    answers.keyFile ??
      (await deps.prompt.ask("File holding the client key the model API issued for the agents:", {
        flag: "--key-file",
      })),
  );
  let key: string;
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch {
    throw new SetupStop(`Cannot read the key file ${keyFile}.`);
  }
  try {
    modelApiUrl(url);
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  await checkModelApiRequiresKey(deps, url, key);
  try {
    configureModelApi({ envFile: deps.envFile, url, keyFile });
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  deps.say(`✓ Model API ${url} accepts the key; copied it into the state directory`);
}

async function checkModelApiRequiresKey(deps: SetupDeps, url: string, key: string): Promise<void> {
  let models: string;
  try {
    models = `${urlFromThisMachine(url)}/models`;
  } catch {
    throw new SetupStop(`Invalid model API URL "${url}".`);
  }
  const get = async (authorization?: string) => {
    try {
      return await deps.fetch(models, {
        headers: authorization ? { authorization } : {},
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new SetupStop(`Nothing answers at ${models}. Start the model API, or check the URL.`);
    }
  };
  const anonymous = await get();
  if (anonymous.ok) {
    throw new SetupStop(
      `The model API answers ${models} without a key. Configure it to require client keys.`,
    );
  }
  const withKey = await get(`Bearer ${key}`);
  if (!withKey.ok) {
    throw new SetupStop(
      `The model API refuses the client key (${withKey.status} from ${models}). Check that the key file holds the key it issued for the agents.`,
    );
  }
}

async function hubStep(answers: SetupAnswers, deps: SetupDeps): Promise<string> {
  deps.say("\n4. Hub");
  const configured = readComposeSettings(deps.envFile).HUB_URL;
  const url =
    answers.hubUrl ??
    configured ??
    (await deps.prompt.ask("Hub URL, such as https://<deployment>.convex.cloud:", {
      flag: "--hub-url",
    }));
  if (!url) throw new SetupStop("Setup needs the hub's URL (--hub-url).");
  try {
    const stored = configureHub({ envFile: deps.envFile, url }).url;
    deps.say(`✓ Hub ${stored}`);
    return stored;
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
}

async function machineKeys(
  deps: SetupDeps,
  stateDir: string,
  hub: string,
): Promise<{ roles: AgentRole[]; changed: boolean }> {
  deps.say("\n5. Machine keys");
  const check = { url: hubUrlFromThisMachine(hub), whoami: deps.whoami };
  const roles: AgentRole[] = [];
  let changed = false;
  for (const { role } of AGENTS) {
    const stored = hasMachineKey(stateDir, role);
    if (stored) {
      const refusal = await storedKeyRefusal(deps, stateDir, role, check);
      if (refusal === undefined) {
        roles.push(role);
        continue;
      }
      deps.say(`  ${refusal} Enter a new one.`);
    } else if (!(await deps.prompt.confirm(`Does this machine run the ${role}?`))) {
      deps.say(`  ${role}: off`);
      continue;
    }
    const key = await deps.prompt.secret(
      `The ${role} machine key for this machine (agm_…, made in the hub's Convex dashboard; not shown):`,
    );
    try {
      const { machine } = await storeMachineKey({ stateDir, role, key, hub: check });
      deps.say(`✓ ${role} machine key of ${machine} (value not shown)`);
    } catch (error) {
      throw new SetupStop((error as Error).message);
    }
    roles.push(role);
    changed = true;
  }
  if (roles.length === 0) {
    throw new SetupStop(
      "This machine runs no agent. Run setup again, or `pnpm factory machine-key <role>`, with a machine key from the hub's Convex dashboard.",
    );
  }
  return { roles, changed };
}

async function storedKeyRefusal(
  deps: SetupDeps,
  stateDir: string,
  role: AgentRole,
  check: { url: string; whoami: Whoami },
): Promise<string | undefined> {
  const key = readFileSync(join(stateDir, agentOf(role).machineKeyFile), "utf8").trim();
  try {
    const identity = await check.whoami(check.url, key);
    if (identity.role !== role) {
      return `The stored ${role} machine key is the ${identity.role}'s key on ${identity.machine}.`;
    }
    deps.say(`✓ ${role} machine key of ${identity.machine}`);
    return undefined;
  } catch (error) {
    if (error instanceof HubRefusal) {
      return `The hub refuses the ${role} machine key: ${error.message}.`;
    }
    throw new SetupStop(`Cannot check the ${role} machine key: ${(error as Error).message}.`);
  }
}
