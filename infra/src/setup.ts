import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BRIDGE_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  configureBoard,
  configureBridgeAccess,
  configureModelEndpoint,
  type HostUser,
  loadComposeSettings,
  MODEL_KEY_FILE,
  readComposeSettings,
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
 * secret is printed: keys go from file to file, and the one key the bridge needs is named by path.
 */
export async function setup(answers: SetupAnswers, deps: SetupDeps): Promise<boolean> {
  try {
    checkPrerequisites(deps);
    const settings = bootstrap(deps);
    await modelEndpoint(answers, deps, settings);
    const principal = await bridge(answers, deps);
    await reviewerKeyOnBridge(deps, principal);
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
  const keyPath = join(current.FACTORY_STATE_DIR ?? "", BRIDGE_KEY_FILE);
  const hasKey = existsSync(keyPath) && readFileSync(keyPath, "utf8").trim() !== "";
  const urlChanged = answers.bridgeUrl !== undefined && origin(answers.bridgeUrl) !== configuredUrl;
  const projectChanged = answers.projectId !== undefined && answers.projectId !== configuredProject;
  if (configuredUrl && configuredPrincipal && hasKey && !urlChanged && !projectChanged) {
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
    const access = configureBridgeAccess({ envFile: deps.envFile, url });
    deps.say(
      `✓ Bridge ${new URL(access.url).origin}, Board producer ${principal}+github-bridge${access.generated ? "; generated the reviewer access key" : ""}`,
    );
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
 * Proves the deployed bridge holds the same reviewer access key, with one read-only call through
 * its Board gateway (`GET /me`). Until it does, shows the one command that stores the key on the
 * bridge's Vercel project, and checks again when the operator asks.
 */
async function reviewerKeyOnBridge(deps: SetupDeps, principal: string): Promise<void> {
  deps.say("\n5. Reviewer access key on the bridge");
  const settings = loadComposeSettings(deps.envFile, {});
  const keyPath = join(settings.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
  const key = readFileSync(keyPath, "utf8").trim();
  const me = `${new URL(settings.GITHUB_BRIDGE_URL ?? "").origin}${BOARD_GATEWAY_ME}`;
  const expected = `${principal}+reviewer`;
  for (;;) {
    let response: Response;
    try {
      response = await deps.fetch(me, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new SetupStop(
        `Nothing answers at ${me}. Check the bridge URL, and that the bridge is deployed.`,
      );
    }
    if (response.ok) {
      const { actor } = (await response.json()) as { actor?: string };
      if (actor === expected) {
        deps.say(`✓ The bridge accepts the reviewer's key; the reviewer acts as ${actor}`);
        return;
      }
      throw new SetupStop(
        `The bridge gives the reviewer the actor ${actor}, not ${expected}: the bridge URL and the project id name different Vercel projects. Run setup again with --bridge-url and --project-id of the same project.`,
      );
    }
    if (response.status === 404) {
      throw new SetupStop(
        `${me} answers 404: no bridge with a Board gateway is deployed at this URL.`,
      );
    }
    const reason = await refusalReason(response);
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
