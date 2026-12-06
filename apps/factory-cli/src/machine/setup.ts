import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentSessionRefused,
  agentKeyOf,
  requestSession,
} from "@access-guild/agent-runtime/agent-session";
import { AGENT_ROLES, type AgentRole, machineName } from "@access-guild/contracts/agent-roles";
import { z } from "zod";
import type { Versions } from "../docker/client.ts";
import { AGENTS } from "./agents.ts";
import {
  createPairingCode,
  newAgentKey,
  PairingFailed,
  pairingAdvice,
  pairMachine,
  readAdminSecret,
  suggestedAgentName,
} from "./pairing.ts";
import {
  AGENT_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  configureBoard,
  configureBridgeAccess,
  configureModelApi,
  type HostUser,
  isPaired,
  loadComposeSettings,
  MODEL_KEY_FILE,
  modelApiUrl,
  readComposeSettings,
  SAME_MACHINE_HOST,
  storeAgentKey,
} from "./state.ts";

const REVIEW_CHANNEL = "review";
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const BOARD_GATEWAY_ME = "/api/board-gateway/me";

export interface SetupAnswers {
  modelApiUrl?: string;
  keyFile?: string;
  bridgeUrl?: string;
  projectId?: string;
  name?: string;
  pairingCode?: string;
  adminSecretFile?: string;
  verify?: boolean;
}

export interface SetupPrompt {
  ask(question: string, options?: { fallback?: string; flag?: string }): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

export interface SetupDeps {
  envFile: string;
  stateDir: string;
  host: HostUser;
  nodeVersion: string;
  dockerProblem(): string | undefined;
  linkedProjectId(): string | undefined;
  fetch: typeof fetch;
  hostname(): string;
  adminSecretFile?: string;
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

const LINKED_PROJECT_FILE = "apps/bridge/.vercel/project.json";
const linkedProject = z.object({ projectId: z.string() });

export function linkedProjectId(root: string): string | undefined {
  const path = resolve(root, LINKED_PROJECT_FILE);
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const parsed = linkedProject.safeParse(parseJson(text));
  return parsed.success ? parsed.data.projectId : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function setup(answers: SetupAnswers, deps: SetupDeps): Promise<boolean> {
  try {
    checkPrerequisites(deps);
    const settings = bootstrap(deps);
    await modelApi(answers, deps, settings);
    const principal = await bridge(answers, deps);
    const newKey = await pairThisMachine(answers, deps, principal);
    deps.say("\n6. Start the agents");
    if (!(await deps.start({ recreate: newKey }))) {
      throw new SetupStop("Not every agent is ready; follow the advice in the lines above.");
    }
    deps.say(
      `✓ Agents running; on Board they work as ${AGENTS.map((agent) => `${principal}+${agent.role}`).join(", ")}.`,
    );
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
      "\nSetup done. Open a non-draft PR in an enabled repository: the reviewer puts 👀 on it, then posts one review (an approval for a PASS, a comment otherwise), and the explainer posts one walkthrough comment.",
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

async function bridge(answers: SetupAnswers, deps: SetupDeps): Promise<string> {
  deps.say("\n4. Bridge");
  const current = readComposeSettings(deps.envFile);
  const configuredUrl = current.BRIDGE_URL ? new URL(current.BRIDGE_URL).origin : undefined;
  const configuredPrincipal = current.BOARD_TRUSTED_PRODUCER?.split("+")[0];
  const configuredProject = /^vercel:project:([^:]+):production$/.exec(
    configuredPrincipal ?? "",
  )?.[1];
  const urlChanged = answers.bridgeUrl !== undefined && origin(answers.bridgeUrl) !== configuredUrl;
  const projectChanged = answers.projectId !== undefined && answers.projectId !== configuredProject;
  if (configuredUrl && configuredPrincipal && !urlChanged && !projectChanged) {
    deps.say(`✓ Bridge ${configuredUrl}, Board producer ${configuredPrincipal}+bridge`);
    return configuredPrincipal;
  }
  const url =
    answers.bridgeUrl ??
    (await deps.prompt.ask(
      `Bridge production domain, such as https://<project>.vercel.app${configuredUrl ? ` [${configuredUrl}]` : ""}:`,
      { ...(configuredUrl ? { fallback: configuredUrl } : {}), flag: "--bridge-url" },
    ));
  const linked = deps.linkedProjectId();
  const projectId =
    answers.projectId ??
    linked ??
    (await deps.prompt.ask(
      `Bridge Vercel project id (Project Settings → General, prj_…)${configuredProject ? ` [${configuredProject}]` : ""}:`,
      { ...(configuredProject ? { fallback: configuredProject } : {}), flag: "--project-id" },
    ));
  if (!PROJECT_ID.test(projectId)) {
    throw new SetupStop(
      `"${projectId}" is not a Vercel project id; it starts with prj_ (Project Settings → General).`,
    );
  }
  if (answers.projectId === undefined && linked) {
    deps.say(`  Project ${linked}, from ${LINKED_PROJECT_FILE}`);
  }
  const principal = `vercel:project:${projectId}:production`;
  try {
    configureBoard({ envFile: deps.envFile, channel: REVIEW_CHANNEL, producer: principal });
    const access = configureBridgeAccess({ envFile: deps.envFile, url });
    deps.say(`✓ Bridge ${new URL(access.url).origin}, Board producer ${principal}+bridge`);
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  return principal;
}

function origin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

async function pairThisMachine(
  answers: SetupAnswers,
  deps: SetupDeps,
  principal: string,
): Promise<boolean> {
  deps.say("\n5. Pair this machine");
  const settings = loadComposeSettings(deps.envFile, {});
  const bridgeUrl = new URL(settings.BRIDGE_URL ?? "").origin;
  const pairingAnswer =
    answers.name !== undefined ||
    answers.pairingCode !== undefined ||
    answers.adminSecretFile !== undefined;
  const keyFile = join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE);
  if (isPaired(settings) && !pairingAnswer) {
    try {
      await sessionOnBridge(deps, bridgeUrl, keyFile, principal);
      return false;
    } catch (error) {
      if (!(error instanceof AgentSessionRefused)) throw error;
      deps.say(`  ${error.message}. Pair this machine again.`);
    }
  }
  const name =
    answers.name ??
    (await deps.prompt.ask(
      `Name for this machine in the agent registry [${suggestedAgentName(deps.hostname())}]:`,
      { fallback: suggestedAgentName(deps.hostname()), flag: "--name" },
    ));
  if (!machineName.safeParse(name).success) {
    throw new SetupStop(
      `"${name}" is not a machine name: use 1 to 40 lowercase letters, digits and inner hyphens.`,
    );
  }
  const code = answers.pairingCode ?? (await pairingCode(answers, deps, bridgeUrl, name));
  const key = newAgentKey();
  try {
    const agent = await pairMachine({
      bridgeUrl,
      code,
      name,
      publicKey: key.publicKey,
      fetch: deps.fetch,
    });
    storeAgentKey(settings.FACTORY_STATE_DIR, key.pem);
    deps.say(`✓ Paired ${agent.name} as ${agent.roles.join(", ")} (key ${agent.fingerprint})`);
  } catch (error) {
    if (error instanceof PairingFailed) throw new SetupStop(pairingAdvice(error, name));
    throw error;
  }
  try {
    await sessionOnBridge(deps, bridgeUrl, keyFile, principal);
  } catch (error) {
    if (error instanceof AgentSessionRefused) throw new SetupStop(`${error.message}.`);
    throw error;
  }
  return true;
}

async function pairingCode(
  answers: SetupAnswers,
  deps: SetupDeps,
  bridgeUrl: string,
  name: string,
): Promise<string> {
  const file =
    answers.adminSecretFile ??
    (deps.adminSecretFile && existsSync(deps.adminSecretFile) ? deps.adminSecretFile : undefined);
  if (!file) {
    return deps.prompt.ask(
      `Pairing code for ${name} (from \`pnpm factory pair create --name ${name} --agents ${AGENT_ROLES.join(",")}\` on a trusted machine; valid 10 minutes):`,
      { flag: "--pairing-code" },
    );
  }
  let adminSecret: string;
  try {
    adminSecret = readAdminSecret(file);
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  try {
    const { code } = await createPairingCode({
      bridgeUrl,
      adminSecret,
      name,
      roles: [...AGENT_ROLES],
      fetch: deps.fetch,
    });
    deps.say(`  Made a pairing code for ${name} with the admin secret in ${resolve(file)}`);
    return code;
  } catch (error) {
    if (error instanceof PairingFailed) throw new SetupStop(pairingAdvice(error, name));
    throw error;
  }
}

async function sessionOnBridge(
  deps: SetupDeps,
  bridgeUrl: string,
  keyFile: string,
  principal: string,
): Promise<void> {
  let key: ReturnType<typeof agentKeyOf>;
  try {
    key = agentKeyOf(readFileSync(keyFile, "utf8"), "This machine's agent key");
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  for (const role of AGENT_ROLES) {
    let session: Awaited<ReturnType<typeof requestSession>>;
    try {
      session = await requestSession({ bridgeUrl, key, role, fetch: deps.fetch });
    } catch (error) {
      if (error instanceof AgentSessionRefused) throw error;
      throw new SetupStop(`Cannot get a session from the bridge: ${(error as Error).message}.`);
    }
    const actor = await gatewayActor(deps, bridgeUrl, session.token);
    if (!actor.ok)
      throw new SetupStop(`The Board gateway refuses this machine's session: ${actor.reason}.`);
    checkActor(actor.actor, principal, role);
    deps.say(
      `✓ This machine is paired as ${session.name} (key ${key.fingerprint}); the ${role} acts as ${actor.actor}`,
    );
  }
}

async function gatewayActor(
  deps: SetupDeps,
  bridgeUrl: string,
  bearer: string,
): Promise<{ ok: true; actor: string | undefined } | { ok: false; reason: string }> {
  const me = `${bridgeUrl}${BOARD_GATEWAY_ME}`;
  let response: Response;
  try {
    response = await deps.fetch(me, {
      headers: { authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new SetupStop(
      `Nothing answers at ${me}. Check the bridge URL, and that the bridge is deployed.`,
    );
  }
  if (response.ok) {
    const { actor } = gatewayIdentity.parse(await response.json());
    return { ok: true, actor };
  }
  if (response.status === 404) {
    throw new SetupStop(
      `${me} answers 404: no bridge with a Board gateway is deployed at this URL.`,
    );
  }
  return { ok: false, reason: await refusalReason(response) };
}

const gatewayIdentity = z.object({ actor: z.string().optional() });
const bridgeRefusal = z.object({
  error: z.object({ message: z.string().optional(), code: z.string().optional() }).optional(),
});

function checkActor(actor: string | undefined, principal: string, role: AgentRole): void {
  const expected = `${principal}+${role}`;
  if (actor !== expected) {
    throw new SetupStop(
      `The bridge gives the ${role} the actor ${actor}, not ${expected}: the bridge URL and the project id name different Vercel projects. Run setup again with --bridge-url and --project-id of the same project.`,
    );
  }
}

async function refusalReason(response: Response): Promise<string> {
  try {
    const body = bridgeRefusal.parse(await response.json());
    return body.error?.message ?? body.error?.code ?? `answer ${response.status}`;
  } catch {
    return `answer ${response.status}`;
  }
}
