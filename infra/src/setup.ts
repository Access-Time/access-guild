import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentSessionRefused,
  agentKeyOf,
  requestSession,
} from "@access-guild/agent-runtime/agent-session";
import { agentName } from "@access-guild/contracts/agent-pairing";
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
  BRIDGE_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  configureBoard,
  configureBridgeAccess,
  configureModelEndpoint,
  type HostUser,
  hasLegacyKey,
  isPaired,
  loadComposeSettings,
  MODEL_KEY_FILE,
  readComposeSettings,
  storeAgentKey,
} from "./state.ts";

/** The local model endpoint most operators run, suggested when nothing is configured yet. */
export const SUGGESTED_ENDPOINT_URL = "http://host.docker.internal:8317/v1";
const REVIEW_CHANNEL = "review";
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const BOARD_GATEWAY_ME = "/api/board-gateway/me";

/** Answers given as flags; each one the wizard would otherwise ask for. */
export interface SetupAnswers {
  endpointUrl?: string;
  keyFile?: string;
  bridgeUrl?: string;
  projectId?: string;
  /** This machine's name in the bridge's agent registry. */
  name?: string;
  /** A pairing code from `pnpm factory pair create`; better typed at the prompt than in history. */
  pairingCode?: string;
  /** The operator's copy of `AGENT_ADMIN_SECRET`: setup then makes the pairing code itself. */
  adminSecretFile?: string;
  /** Use the legacy reviewer access key (`REVIEWER_ACCESS_KEY`) instead of pairing. */
  legacyKey?: boolean;
  /** Run `verify` at the end: true, false, or undefined to ask. */
  verify?: boolean;
}

/** How the wizard talks to the operator. Without a terminal, `ask` fails and `confirm` answers no. */
export interface SetupPrompt {
  ask(question: string, options?: { fallback?: string; flag?: string }): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

/** What the wizard reaches outside its own files, so tests can stand in for each part. */
export interface SetupDeps {
  envFile: string;
  /** Where `bootstrap` puts credentials when nothing is set up yet. */
  stateDir: string;
  host: HostUser;
  nodeVersion: string;
  /** Why Docker with Compose v2 cannot be used, or undefined when it can. */
  dockerProblem(): string | undefined;
  /** The project id in `apps/github/.vercel/project.json`, when the bridge is linked here. */
  linkedProjectId(): string | undefined;
  fetch: typeof fetch;
  /** This host's name, from which the suggested machine name is made. */
  hostname(): string;
  /** The usual place of the operator's admin secret copy; used when a file is there. */
  adminSecretFile?: string;
  /** Host checks after bootstrap: secret ownership and the reviewer's volume ownership. */
  checkHost(settings: ComposeSettings): void;
  /** `pnpm factory up`. */
  start(): Promise<void>;
  /** `pnpm factory verify`; true when it passed. */
  verify(): Promise<boolean>;
  prompt: SetupPrompt;
  say(line: string): void;
}

/** A step that cannot go on; its message tells the operator what to do. */
class SetupStop extends Error {}

/**
 * `pnpm factory setup`: takes a checkout from nothing to a running reviewer. The GitHub App and the
 * bridge's Vercel project must exist already (see docs/setup.md). Every step first looks at what is
 * set up, skips what is done and asks only for what it cannot find; it is safe to run again. No
 * secret is printed: keys go from file to file, and the machine's own agent key never leaves the
 * state directory (only its public half goes to the bridge).
 */
export async function setup(answers: SetupAnswers, deps: SetupDeps): Promise<boolean> {
  try {
    checkPrerequisites(deps);
    const settings = bootstrap(deps);
    await modelEndpoint(answers, deps, settings);
    const principal = await bridge(answers, deps);
    await pairThisMachine(answers, deps, principal);
    deps.say("\n6. Start the reviewer");
    await deps.start();
    deps.say(`✓ Reviewer running; it works on Board as ${principal}+reviewer.`);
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
      "\nSetup done. Open a non-draft PR in an enabled repository: the reviewer puts 👀 on it, then posts one review (an approval for a PASS, a comment otherwise).",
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
    `✓ ${result.created ? "Created" : "Kept"} the reviewer's credentials in ${result.stateDir} (values not shown)`,
  );
  return result.settings;
}

/** The model endpoint as this machine reaches it: `host.docker.internal` is the host itself. */
function hostSideUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname === "host.docker.internal") parsed.hostname = "127.0.0.1";
  return parsed.toString().replace(/\/+$/, "");
}

async function modelEndpoint(
  answers: SetupAnswers,
  deps: SetupDeps,
  settings: ComposeSettings,
): Promise<void> {
  deps.say("\n3. Model endpoint");
  const keyPath = join(settings.FACTORY_STATE_DIR, MODEL_KEY_FILE);
  const configured = settings.MODEL_ENDPOINT_URL;
  const storedKey = existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "";
  const changed =
    answers.keyFile !== undefined ||
    (answers.endpointUrl !== undefined && answers.endpointUrl !== configured);
  if (configured && storedKey && !changed) {
    await checkModelEndpoint(deps, configured, storedKey);
    deps.say(`✓ Model endpoint ${configured} accepts the reviewer's key`);
    return;
  }
  const url =
    answers.endpointUrl ??
    (await deps.prompt.ask(`Model endpoint base URL [${configured ?? SUGGESTED_ENDPOINT_URL}]:`, {
      fallback: configured ?? SUGGESTED_ENDPOINT_URL,
      flag: "--endpoint-url",
    }));
  const keyFile = resolve(
    answers.keyFile ??
      (await deps.prompt.ask("File holding the client key the endpoint issued for the reviewer:", {
        flag: "--key-file",
      })),
  );
  let key: string;
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch {
    throw new SetupStop(`Cannot read the key file ${keyFile}.`);
  }
  await checkModelEndpoint(deps, url, key);
  try {
    configureModelEndpoint({ envFile: deps.envFile, url, keyFile });
  } catch (error) {
    throw new SetupStop((error as Error).message);
  }
  deps.say(`✓ Model endpoint ${url} accepts the key; copied it into the state directory`);
}

/** The endpoint must refuse a request without a key and accept one with the reviewer's key. */
async function checkModelEndpoint(deps: SetupDeps, url: string, key: string): Promise<void> {
  let models: string;
  try {
    models = `${hostSideUrl(url)}/models`;
  } catch {
    throw new SetupStop(`Invalid model endpoint URL "${url}".`);
  }
  const get = async (authorization?: string) => {
    try {
      return await deps.fetch(models, {
        headers: authorization ? { authorization } : {},
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new SetupStop(
        `Nothing answers at ${models}. Start the model endpoint, or check the URL.`,
      );
    }
  };
  const anonymous = await get();
  if (anonymous.ok) {
    throw new SetupStop(
      `The model endpoint answers ${models} without a key. Configure it to require client keys.`,
    );
  }
  const withKey = await get(`Bearer ${key}`);
  if (!withKey.ok) {
    throw new SetupStop(
      `The model endpoint refuses the client key (${withKey.status} from ${models}). Check that the key file holds the key it issued for the reviewer.`,
    );
  }
}

/** Points the reviewer at the bridge and its Board producer; answers the bridge's principal. */
async function bridge(answers: SetupAnswers, deps: SetupDeps): Promise<string> {
  deps.say("\n4. Bridge");
  const current = readComposeSettings(deps.envFile);
  const configuredUrl = current.GITHUB_BRIDGE_URL
    ? new URL(current.GITHUB_BRIDGE_URL).origin
    : undefined;
  const configuredPrincipal = current.BOARD_TRUSTED_PRODUCER?.split("+")[0];
  const configuredProject = /^vercel:project:([^:]+):production$/.exec(
    configuredPrincipal ?? "",
  )?.[1];
  const urlChanged = answers.bridgeUrl !== undefined && origin(answers.bridgeUrl) !== configuredUrl;
  const projectChanged = answers.projectId !== undefined && answers.projectId !== configuredProject;
  if (configuredUrl && configuredPrincipal && !urlChanged && !projectChanged) {
    deps.say(`✓ Bridge ${configuredUrl}, Board producer ${configuredPrincipal}+github-bridge`);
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
    deps.say(`  Project ${linked}, from apps/github/.vercel/project.json`);
  }
  const principal = `vercel:project:${projectId}:production`;
  try {
    configureBoard({ envFile: deps.envFile, channel: REVIEW_CHANNEL, producer: principal });
    const access = configureBridgeAccess({ envFile: deps.envFile, url, legacyKey: false });
    deps.say(`✓ Bridge ${new URL(access.url).origin}, Board producer ${principal}+github-bridge`);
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

/**
 * Pairs this machine with the bridge's agent registry, or proves the pairing it has. A paired
 * machine gets a session token and checks it with one read-only call through the Board gateway
 * (`GET /me`). An unpaired one makes a new agent key, pairs its public half with a pairing code
 * (typed, given as a flag, or made here from the operator's admin secret file), stores the private
 * key 0400 and checks the same way. With `--legacy-key`, or when the machine holds only the legacy
 * reviewer access key and no pairing answer is given, it checks that key instead.
 */
async function pairThisMachine(
  answers: SetupAnswers,
  deps: SetupDeps,
  principal: string,
): Promise<void> {
  deps.say("\n5. Pair this machine");
  const settings = loadComposeSettings(deps.envFile, {});
  const bridgeUrl = new URL(settings.GITHUB_BRIDGE_URL ?? "").origin;
  const pairingAnswer =
    answers.name !== undefined ||
    answers.pairingCode !== undefined ||
    answers.adminSecretFile !== undefined;
  if (answers.legacyKey || (!isPaired(settings) && hasLegacyKey(settings) && !pairingAnswer)) {
    if (!hasLegacyKey(settings)) {
      configureBridgeAccess({ envFile: deps.envFile, url: bridgeUrl });
      deps.say("  Generated the legacy reviewer access key (value not shown)");
    }
    await legacyKeyOnBridge(deps, principal);
    return;
  }
  const keyFile = join(settings.FACTORY_STATE_DIR, AGENT_KEY_FILE);
  if (isPaired(settings) && !pairingAnswer) {
    try {
      await sessionOnBridge(deps, bridgeUrl, keyFile, principal);
      return;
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
  if (!agentName.safeParse(name).success) {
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
}

/** The pairing code: made here with the admin secret file when there is one, else asked for. */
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
      `Pairing code for ${name} (from \`pnpm factory pair create --name ${name} --agents reviewer\` on a trusted machine; valid 10 minutes):`,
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
      roles: ["reviewer"],
      fetch: deps.fetch,
    });
    deps.say(`  Made a pairing code for ${name} with the admin secret in ${resolve(file)}`);
    return code;
  } catch (error) {
    if (error instanceof PairingFailed) throw new SetupStop(pairingAdvice(error, name));
    throw error;
  }
}

/** A session token for this machine's key, checked with `GET /me` on the Board gateway. */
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
  let session: Awaited<ReturnType<typeof requestSession>>;
  try {
    session = await requestSession({ bridgeUrl, key, role: "reviewer", fetch: deps.fetch });
  } catch (error) {
    if (error instanceof AgentSessionRefused) throw error;
    throw new SetupStop(`Cannot get a session from the bridge: ${(error as Error).message}.`);
  }
  const actor = await gatewayActor(deps, bridgeUrl, session.token);
  if (!actor.ok)
    throw new SetupStop(`The Board gateway refuses this machine's session: ${actor.reason}.`);
  checkActor(actor.actor, principal);
  deps.say(
    `✓ This machine is paired as ${session.name} (key ${key.fingerprint}); the reviewer acts as ${actor.actor}`,
  );
}

/** `GET /me` on the Board gateway with `bearer`: the actor it gives, or why it refused. */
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
    const { actor } = (await response.json()) as { actor?: string };
    return { ok: true, actor };
  }
  if (response.status === 404) {
    throw new SetupStop(
      `${me} answers 404: no bridge with a Board gateway is deployed at this URL.`,
    );
  }
  return { ok: false, reason: await refusalReason(response) };
}

function checkActor(actor: string | undefined, principal: string): void {
  const expected = `${principal}+reviewer`;
  if (actor !== expected) {
    throw new SetupStop(
      `The bridge gives the reviewer the actor ${actor}, not ${expected}: the bridge URL and the project id name different Vercel projects. Run setup again with --bridge-url and --project-id of the same project.`,
    );
  }
}

/**
 * The legacy path: proves the deployed bridge holds the same reviewer access key, with one
 * read-only call through its Board gateway (`GET /me`). Until it does, shows the one command that
 * stores the key on the bridge's Vercel project, and checks again when the operator asks.
 */
async function legacyKeyOnBridge(deps: SetupDeps, principal: string): Promise<void> {
  const settings = loadComposeSettings(deps.envFile, {});
  const keyPath = join(settings.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
  const key = readFileSync(keyPath, "utf8").trim();
  const bridgeUrl = new URL(settings.GITHUB_BRIDGE_URL ?? "").origin;
  for (;;) {
    const answer = await gatewayActor(deps, bridgeUrl, key);
    if (answer.ok) {
      checkActor(answer.actor, principal);
      deps.say(
        `✓ The bridge accepts the legacy reviewer access key; the reviewer acts as ${answer.actor}`,
      );
      return;
    }
    const reason = answer.reason;
    deps.say(`  The bridge refuses the reviewer's key: ${reason}.`);
    deps.say("  Store the key on the bridge's Vercel project, from apps/github:");
    deps.say(
      `    tr -d '\\n' < ${keyPath} | vercel env add REVIEWER_ACCESS_KEY production --sensitive`,
    );
    deps.say(
      "  If the variable exists already, remove it first: vercel env rm REVIEWER_ACCESS_KEY production",
    );
    deps.say(
      "  Then redeploy production (Deployments → ⋯ → Redeploy) so the bridge reads the new value.",
    );
    if (!(await deps.prompt.confirm("Check the bridge again?"))) {
      throw new SetupStop(
        "The bridge does not accept the reviewer's key yet. Run `pnpm factory setup` again after the redeploy.",
      );
    }
  }
}

async function refusalReason(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string; code?: string } };
    return body.error?.message ?? body.error?.code ?? `answer ${response.status}`;
  } catch {
    return `answer ${response.status}`;
  }
}
