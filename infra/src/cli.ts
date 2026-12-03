import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { agentSession } from "@access-guild/agent-runtime/agent-session";
import { AGENT_ROLES, type AgentRole, agentName } from "@access-guild/contracts/agent-pairing";
import { RECONCILE_CRON } from "@access-guild/github/reconcile-schedule";
import { board } from "@vercel/board";
import { acceptanceFixturesProblem, boardAcceptance, dockerReviewer } from "./board-acceptance.ts";
import {
  BOARD_OUTPUT_MAX_BYTES,
  boardViewCommand,
  canReadChannel,
  openTasks,
  selectTasks,
} from "./board-view.ts";
import { bridgeAcceptance, reconcileOnDemand } from "./bridge-acceptance.ts";
import {
  checkReviewerVolumeOwnership,
  compose,
  composeInteractive,
  type DockerContext,
  docker,
  runningReviewerModel,
  runningReviewerSetting,
} from "./docker.ts";
import type { ReviewerBearer } from "./board-gateway-client.ts";
import { EveClient } from "./eve-client.ts";
import { journeyAcceptance } from "./journey-acceptance.ts";
import {
  agentsTable,
  createPairingCode,
  DEFAULT_ADMIN_SECRET_FILE,
  listAgents,
  readAdminSecret,
  revokeAgent,
  rotateMachineKey,
} from "./pairing.ts";
import { publicationAcceptance } from "./publication-acceptance.ts";
import { BOARD_VERIFY_BRANCHES, boardVerifyRepository } from "./review-acceptance.ts";
import { type SetupPrompt, setup } from "./setup.ts";
import {
  AGENT_KEY_FILE,
  BRIDGE_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  checkReviewerSecretAccess,
  checkReviewerStartable,
  configureBoard,
  configureBridgeAccess,
  configureModelEndpoint,
  currentHost,
  hasLegacyKey,
  isPaired,
  loadComposeSettings,
  MODEL_KEY_FILE,
  readComposeSettings,
  SECRET_FILES,
  storeAgentKey,
} from "./state.ts";
import { verify } from "./verify.ts";

const USAGE = `Usage: pnpm factory <command> [options]

  setup [--endpoint-url URL] [--key-file PATH] [--bridge-url URL] [--project-id ID]
        [--name MACHINE] [--pairing-code CODE | --admin-secret-file PATH] [--legacy-key]
        [--verify | --no-verify]
                 Guided setup of this checkout, from nothing to a running reviewer: checks
                 Node and Docker, bootstraps credentials, checks and sets the model endpoint,
                 points the reviewer at the bridge, pairs this machine with the bridge (a new
                 agent key, kept in the state directory, and a pairing code from \`pair create\`;
                 with your admin secret file here, setup makes the code itself), proves the
                 bridge's Board gateway accepts it, starts the reviewer and offers \`verify\`.
                 Type the pairing code at the prompt rather than as a flag, so it stays out of
                 shell history. --legacy-key uses the legacy reviewer access key instead. Needs
                 the GitHub App and the bridge's Vercel project (docs/setup.md). Skips what is
                 done and asks only what it cannot find; safe to run again. Never prints a secret.
  bootstrap [--model ID] [--port N] [--state-dir DIR]
                 Provision local credentials and Compose settings (idempotent).
  model-endpoint --url URL --key-file PATH
                 Points the reviewer at an OpenAI-compatible model endpoint that runs outside
                 this project and copies the client key it issued into the state directory.
                 Use https:// for a remote endpoint. Plain http:// is accepted only for an
                 endpoint on the same machine (http://host.docker.internal:<port>/...).
                 The key is never printed.
  up             Build and start the reviewer, wait until ready. Needs
                 \`pnpm factory setup\` (or \`model-endpoint\` and a paired machine) first.
  status         Show service state and reviewer health.
  down           Stop services. Never removes volumes or credentials.
  verify [--restart] [--provider-failure] [--review [--review-set all|general|spec]]
         [--evidence DIR]
                 Real acceptance: rejected credentials, authenticated Eve turn
                 through the model endpoint, hardening and secret checks.
                 --restart: the reviewer starts clean (empty Eve store) after a restart and
                 after container replacement, and serves new turns.
                 --provider-failure: an unserved model fails visibly, without fallback.
                 --review: real-model general review of synthetic fixture PRs (known
                 defects found, unreadable code INCOMPLETE, fresh attempts), the resolved
                 tool inventory, and denied capabilities; then Spec review
                 evaluations against a broad two-phase spec (Standards PASS/Spec FAIL and
                 the reverse, narrow scope with notes only, unusable sources, a truncated
                 spec), each with contract checks and a semantic evaluation recorded apart.
                 --review-set general|spec runs only one of the two groups.
  bridge-verify --url URL --repo OWNER/NAME --pr N --webhook-secret-file PATH
                --producer PRINCIPAL [--channel NAME] [--board-name NAME] [--team SLUG]
                [--wait SECONDS] [--draft-pr N] [--fork-pr N] [--disallowed-repo OWNER/NAME]
                [--expect-supersession] [--repository-access]
                [--missed-pr N --cron-secret-file PATH [--reconcile-url URL]
                 [--schedule-wait SECONDS]] [--evidence DIR]
                 Hosted acceptance of the deployed GitHub bridge: finds the task GitHub's own
                 delivery admitted for the PR's current head, checks its producer and contract,
                 that older heads' tasks are superseded (--expect-supersession: after you pushed
                 a commit to the PR), sends unsigned, tampered and replayed deliveries (each
                 signed one that admits or finds a task must answer within GitHub's 10 s
                 deadline), and claims then releases the task. --missed-pr checks recovery
                 of a PR opened while the App's webhook was inactive: the five-minute schedule
                 registered on the deployment admitted it, unauthenticated runs are refused, and
                 an on-demand run duplicates nothing. --repository-access claims the task as
                 the reviewer through the bridge's Board gateway with this machine's credential
                 (a session for its paired agent key, else the legacy key) and checks, while it
                 is claimed, that the bridge grants it a read-only token scoped to the task's repository that reads the
                 pinned head, cannot write or see --disallowed-repo, and is refused after release.
                 Uses your Vercel login for Board; never prints the webhook or cron secret,
                 the reviewer's credential or a granted token.
  board [tasks|read|tail|whoami] [--channel NAME] [--team SLUG] [--json]
                 Read-only Board views of the review channel, for debugging, with your Vercel
                 login: open tasks (default), the latest threads with their labels, live events
                 until Ctrl-C, or what Board lets you do. Uses the board of the bridge's linked
                 Vercel project (apps/github) and the channel from .env, else \`review\`.
  bridge-reconcile --url URL --cron-secret-file PATH
                 Runs the deployed bridge's reconciliation now over every enabled repository's
                 open PRs (when enabling or recovering the bridge) and prints each outcome.
  board-setup --producer PRINCIPAL [--channel review]
                 Points the reviewer's Board worker at the review channel and the bridge
                 producer actor it trusts (<PRINCIPAL>+github-bridge, PRINCIPAL being the
                 bridge's production principal). Non-secret settings only: the reviewer
                 reaches Board through the bridge's Board gateway as a paired machine, so an
                 old reviewer Board token in the state directory is deleted.
                 Run \`pnpm factory up\` afterwards.
  bridge-access --url https://<bridge production domain> [--legacy-key [--rotate]]
                 Points the reviewer at the deployed bridge: its repository-access route, its
                 Board gateway (/api/board-gateway) and agent pairing (/api/agents), all from
                 this one URL. --legacy-key also generates the legacy reviewer access key in
                 the state directory once (--rotate replaces it); it is never printed: store the
                 same file as the bridge project's sensitive REVIEWER_ACCESS_KEY (docs/setup.md).
                 A machine that is paired needs no legacy key.
  pair create --name MACHINE --agents reviewer[,…] [--admin-secret-file PATH] [--url URL]
                 On a trusted machine: makes a one-use pairing code for MACHINE, valid for 10
                 minutes, with your copy of the bridge's AGENT_ADMIN_SECRET (default
                 ~/.access-guild/admin-secret, mode 600). Prints only the code; type it into
                 \`pnpm factory setup --name MACHINE\` on that machine. The bridge URL is --url,
                 else the one in .env.
  pair rotate [--url URL]
                 Replaces this machine's agent key: the current key signs the new public key,
                 the bridge ends the old key and records the new one. Restart the reviewer
                 afterwards (\`pnpm factory down && pnpm factory up\`).
  agents [--json] [--admin-secret-file PATH] [--url URL]
                 Lists the bridge's agent registry: each machine's name, roles, key
                 fingerprint, status, pairing time and last session. Uses the admin secret file
                 when there is one, else this machine's own session.
  agents revoke MACHINE [--admin-secret-file PATH] [--url URL]
                 Ends every active key of MACHINE in the registry, with the admin secret. Its
                 session tokens stop working when they expire, within 15 minutes.
  board-verify --team SLUG [--board-name NAME] --repo OWNER/NAME
               [--idle SECONDS] [--wait SECONDS] [--evidence DIR]
  board-verify --fixture-repository DIR
                 Hosted acceptance of the reviewer's Board lifecycle through the deployed
                 bridge. The run stops the reviewer and asks you to open the acceptance PR
                 between board-verify's fixture branches (--fixture-repository writes them for
                 you to push once). The trusted task is the one the bridge admits for that PR.
                 The run holds it through the gateway with the reviewer's credential, stages the
                 fixture, and starts the reviewer again. Checks zero idle inference, work by
                 other principals and held work left alone, the completed task and its accepted
                 report from real analysis of the staged fixture, and the Board gateway's
                 refusals (task creation, top-level post, edit, label change, another channel).
                 Your Vercel login observes and cancels. --wait defaults to 600. Needs
                 REVIEW_ACCEPTANCE_FIXTURES=on in .env and \`pnpm factory up\` first (the
                 reviewer reads staged fixtures only then); remove it and run \`up\` after.
  publication-verify --url https://<bridge production domain> --repo OWNER/NAME --pr N
                --producer PRINCIPAL --reviewer-actor ACTOR [--channel NAME] [--board-name NAME]
                [--team SLUG] [--wait SECONDS] [--denied-wait SECONDS]
                [--github-token-file PATH] [--evidence DIR]
                [--recovery --cron-secret-file PATH [--schedule-wait SECONDS]]
                 Hosted acceptance of review publication with your Vercel login, the deployed
                 bridge and the running reviewer: the publication watcher registered through the
                 bridge's Board route, the PR's current-head task completed by the reviewer and
                 published as one review (APPROVE for a PASS, else COMMENT) on the reviewed commit (marker, verdict,
                 confidence, spec coverage, inline comments only on the report's locations), a
                 published publication record on the still-completed task, and a forged
                 completion (made as you) and a forged wake-up publishing nothing. --github-token-file is a read-only
                 token for a private repository; it is never printed. --recovery proves scheduled
                 publication recovery instead: with the watcher paused on the bridge
                 (BOARD_PUBLICATION_WATCHER=paused, redeployed), the recovery cron is registered,
                 the route refuses runs without CRON_SECRET, a scheduled run (within
                 --schedule-wait, default 660) publishes the missed completion, and an operator
                 run then finds it already published.
  journey-verify --url https://<bridge production domain> --repo OWNER/NAME
                --webhook-secret-file PATH --producer PRINCIPAL --reviewer-actor ACTOR
                --general-pr N [--spec-pr N] [--incomplete-pr N] [--team SLUG]
                [--board-name NAME] [--channel NAME] [--disallowed-repo OWNER/NAME]
                [--fork-pr N] [--repository-access]
                [--intake-wait SECONDS] [--wait SECONDS] [--denied-wait SECONDS]
                [--github-token-file PATH] [--evidence DIR]
                 The complete deployed review journey on a controlled repository's seeded PRs,
                 composing bridge-verify (with the reviewer stopped) and publication-verify (after
                 starting it): signed intake, real Eve review, accepted completion, GitHub review
                 and Board publication record. It then checks each review's content (general
                 review without a spec, blocking Standards and Spec findings, INCOMPLETE never
                 PASS), the trace from task to GitHub review, and lists unmet prerequisites
                 (reviewer settings, seeded PRs, companion runs without passing evidence,
                 unsupported checks) as blockers. Exits
                 0 only when every check passed and nothing is blocked.`;

const ROOT = resolve(import.meta.dirname, "../..");
const ENV_FILE = resolve(ROOT, ".env");
const ctx: DockerContext = { root: ROOT };

/**
 * Settings every command (and the Compose runs it starts) uses. Refuses shell-exported
 * overrides of `.env`, a root reviewer uid/gid and an invalid retention.
 */
function settings(): ComposeSettings {
  return loadComposeSettings(ENV_FILE);
}

/** Selected vs. running model; Eve compiles the model into the image at build time. */
function modelReport(current: ComposeSettings): string {
  const running = runningReviewerModel(ctx);
  if (running === undefined) {
    return `reviewer not running (selected model-endpoint/${current.REVIEWER_MODEL})`;
  }
  if (running === null) {
    return "running reviewer image predates the model label; run `pnpm factory up` to rebuild";
  }
  const mismatch =
    running === current.REVIEWER_MODEL
      ? ""
      : `; .env selects model-endpoint/${current.REVIEWER_MODEL}, run \`pnpm factory up\` to rebuild`;
  return `model model-endpoint/${running}${mismatch}`;
}

/** Whether the factory's reviewer container is running; no Docker means it is not. */
function reviewerRunning(): boolean {
  try {
    return (
      docker(ctx, [
        "ps",
        "-q",
        "--filter",
        "label=com.docker.compose.project=access-guild-factory",
        "--filter",
        "label=com.docker.compose.service=reviewer",
        "--filter",
        "status=running",
      ]).trim() !== ""
    );
  } catch {
    return false;
  }
}

/** Reads an operator-held secret file without ever printing it. */
function secretFile(path: string, what: string): string {
  const secret = readFileSync(resolve(path), "utf8").trim();
  if (!secret) throw new Error(`The ${what} file is empty.`);
  return secret;
}

/**
 * The bridge project's cron jobs as the Vercel CLI reports them (`vercel crons list --json`,
 * run in the linked `apps/github`), or null when the CLI cannot read them. The JSON shape is
 * not documented, so every object with a `path` and `schedule` counts.
 */
async function deployedCrons(): Promise<{ path: string; schedule: string }[] | null> {
  const listed = spawnSync("vercel", ["crons", "list", "--json"], {
    cwd: resolve(ROOT, "apps/github"),
    encoding: "utf8",
  });
  if (listed.status !== 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(listed.stdout);
  } catch {
    return null;
  }
  const crons: { path: string; schedule: string }[] = [];
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    const { path, schedule } = value as Record<string, unknown>;
    if (typeof path === "string" && typeof schedule === "string") crons.push({ path, schedule });
    for (const nested of Object.values(value)) visit(nested);
  };
  visit(json);
  return crons;
}

/** Builds and starts the reviewer and waits until ready; answers the running model. */
async function up(): Promise<string> {
  const current = settings();
  checkReviewerStartable(current);
  checkReviewerSecretAccess(current, currentHost());
  checkReviewerVolumeOwnership(ctx, current.REVIEWER_UID, current.REVIEWER_GID);
  await composeInteractive(ctx, ["up", "-d", "--build", "--wait", "--remove-orphans"]);
  await new EveClient(`http://127.0.0.1:${current.REVIEWER_PORT}`, undefined).waitReady();
  const running = runningReviewerModel(ctx);
  if (running !== current.REVIEWER_MODEL) {
    throw new Error(
      `Reviewer runs ${running ? `model-endpoint/${running}` : "no labelled reviewer image"} but .env selects model-endpoint/${current.REVIEWER_MODEL}; check the build output and run \`pnpm factory up\` again.`,
    );
  }
  console.log(
    `Reviewer ready at http://127.0.0.1:${current.REVIEWER_PORT} (model model-endpoint/${running}).`,
  );
  return running;
}

/** The reviewer's non-secret Board and bridge settings from `.env`. */
function reviewerSettings(): Record<string, string | undefined> {
  const env = readComposeSettings(ENV_FILE);
  return {
    BOARD_REVIEW_CHANNEL: env.BOARD_REVIEW_CHANNEL,
    BOARD_TRUSTED_PRODUCER: env.BOARD_TRUSTED_PRODUCER,
    GITHUB_BRIDGE_URL: env.GITHUB_BRIDGE_URL,
  };
}

/** Why Docker with Compose v2 cannot be used here, or undefined when it can. */
function dockerProblem(): string | undefined {
  const version = spawnSync("docker", ["compose", "version", "--short"], { encoding: "utf8" });
  if (version.error) return "Docker is not installed; install Docker with Compose v2.";
  if (version.status !== 0 || !/^v?2\./.test(version.stdout.trim())) {
    return "Docker Compose v2 is not available (`docker compose version`); install or update Docker.";
  }
  const info = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    encoding: "utf8",
  });
  if (info.status !== 0) return "Docker is not running; start Docker and run setup again.";
  return undefined;
}

/** The bridge's Vercel project id, when `apps/github` is linked in this checkout. */
function linkedProjectId(): string | undefined {
  const path = resolve(ROOT, "apps/github/.vercel/project.json");
  if (!existsSync(path)) return undefined;
  try {
    const { projectId } = JSON.parse(readFileSync(path, "utf8")) as { projectId?: unknown };
    return typeof projectId === "string" ? projectId : undefined;
  } catch {
    return undefined;
  }
}

/** The bridge's origin: `--url`, else the one `.env` points the reviewer at. */
function bridgeOrigin(url: string | undefined): string {
  const configured = url ?? readComposeSettings(ENV_FILE).GITHUB_BRIDGE_URL;
  if (!configured) {
    throw new Error(
      "No bridge URL: pass --url https://<bridge production domain>, or run `pnpm factory setup`.",
    );
  }
  try {
    return new URL(configured).origin;
  } catch {
    throw new Error(`Invalid bridge URL "${configured}".`);
  }
}

/**
 * The reviewer's bearer for acceptance runs, as the reviewer itself would present it: a session
 * token for this machine's paired agent key (renewed when needed), else the legacy reviewer access
 * key. Read here, never printed.
 */
function reviewerBearer(bridgeUrl: string): ReviewerBearer {
  const current = settings();
  if (isPaired(current)) {
    const session = agentSession({
      bridgeUrl,
      keyFile: join(current.FACTORY_STATE_DIR, AGENT_KEY_FILE),
      role: "reviewer",
    });
    return () => session.token();
  }
  if (hasLegacyKey(current)) {
    return secretFile(join(current.FACTORY_STATE_DIR, BRIDGE_KEY_FILE), "reviewer access key");
  }
  throw new Error("This machine is not paired with the bridge; run `pnpm factory setup` first.");
}

/** The machine's roles from `--agents reviewer[,…]`. */
function agentRolesOf(value: string | undefined): AgentRole[] {
  if (!value) throw new Error(`pair create needs --agents (${AGENT_ROLES.join(", ")}).`);
  const roles = [...new Set(value.split(",").map((role) => role.trim()))];
  for (const role of roles) {
    if (!(AGENT_ROLES as readonly string[]).includes(role)) {
      throw new Error(`Unknown agent role "${role}"; roles are ${AGENT_ROLES.join(", ")}.`);
    }
  }
  return roles as AgentRole[];
}

function machineName(value: string | undefined, command: string): string {
  if (!value) throw new Error(`${command} needs a machine name; see \`pnpm factory --help\`.`);
  if (!agentName.safeParse(value).success) {
    throw new Error(
      `"${value}" is not a machine name: use 1 to 40 lowercase letters, digits and inner hyphens.`,
    );
  }
  return value;
}

/** Questions on the terminal. Without one, a question names its flag and \`confirm\` answers no. */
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

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      "endpoint-url": { type: "string" },
      "bridge-url": { type: "string" },
      "project-id": { type: "string" },
      verify: { type: "boolean" },
      model: { type: "string" },
      "key-file": { type: "string" },
      port: { type: "string" },
      "state-dir": { type: "string" },
      restart: { type: "boolean", default: false },
      "provider-failure": { type: "boolean", default: false },
      review: { type: "boolean", default: false },
      "review-set": { type: "string" },
      json: { type: "boolean", default: false },
      evidence: { type: "string" },
      url: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      "webhook-secret-file": { type: "string" },
      producer: { type: "string" },
      channel: { type: "string" },
      "board-name": { type: "string" },
      team: { type: "string" },
      wait: { type: "string" },
      "draft-pr": { type: "string" },
      "fork-pr": { type: "string" },
      "disallowed-repo": { type: "string" },
      "expect-supersession": { type: "boolean", default: false },
      "missed-pr": { type: "string" },
      "cron-secret-file": { type: "string" },
      "reconcile-url": { type: "string" },
      "schedule-wait": { type: "string" },
      "token-file": { type: "string" },
      "vercel-login": { type: "boolean", default: false },
      "fixture-repository": { type: "string" },
      idle: { type: "string" },
      rotate: { type: "boolean", default: false },
      "repository-access": { type: "boolean", default: false },
      "reviewer-actor": { type: "string" },
      "denied-wait": { type: "string" },
      "github-token-file": { type: "string" },
      recovery: { type: "boolean", default: false },
      "general-pr": { type: "string" },
      "spec-pr": { type: "string" },
      "incomplete-pr": { type: "string" },
      "intake-wait": { type: "string" },
      name: { type: "string" },
      agents: { type: "string" },
      "admin-secret-file": { type: "string" },
      "pairing-code": { type: "string" },
      "legacy-key": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }

  switch (command) {
    case "setup":
      return (await setup(
        {
          ...(values["endpoint-url"] ? { endpointUrl: values["endpoint-url"] } : {}),
          ...(values["key-file"] ? { keyFile: values["key-file"] } : {}),
          ...(values["bridge-url"] ? { bridgeUrl: values["bridge-url"] } : {}),
          ...(values["project-id"] ? { projectId: values["project-id"] } : {}),
          ...(values.name ? { name: values.name } : {}),
          ...(values["pairing-code"] ? { pairingCode: values["pairing-code"] } : {}),
          ...(values["admin-secret-file"] ? { adminSecretFile: values["admin-secret-file"] } : {}),
          ...(values["legacy-key"] ? { legacyKey: true } : {}),
          ...(values.verify === undefined ? {} : { verify: values.verify }),
        },
        {
          envFile: ENV_FILE,
          stateDir: resolve(ROOT, ".state"),
          host: currentHost(),
          nodeVersion: process.versions.node,
          dockerProblem,
          linkedProjectId,
          fetch,
          hostname,
          adminSecretFile: DEFAULT_ADMIN_SECRET_FILE,
          checkHost: (current) => {
            checkReviewerSecretAccess(current, currentHost());
            checkReviewerVolumeOwnership(ctx, current.REVIEWER_UID, current.REVIEWER_GID);
          },
          start: async () => {
            await up();
          },
          verify: () =>
            verify(ctx, settings(), {
              restart: false,
              providerFailure: false,
              review: false,
              reviewSet: "all",
              evidenceDir: undefined,
            }),
          prompt: terminalPrompt(),
          say: (line) => console.log(line),
        },
      ))
        ? 0
        : 1;
    case "bootstrap": {
      const previous = readComposeSettings(ENV_FILE);
      const result = bootstrapState({
        stateDir: resolve(
          values["state-dir"] ?? previous.FACTORY_STATE_DIR ?? resolve(ROOT, ".state"),
        ),
        envFile: ENV_FILE,
        ...(values.model ? { reviewerModel: values.model } : {}),
        ...(values.port ? { reviewerPort: values.port } : {}),
      });
      checkReviewerSecretAccess(result.settings, currentHost());
      checkReviewerVolumeOwnership(ctx, result.settings.REVIEWER_UID, result.settings.REVIEWER_GID);
      console.log(
        `${result.created ? "Created" : "Kept existing"} credentials in ${result.stateDir} (values not shown).`,
      );
      console.log(`Settings written to ${result.envFile}.`);
      console.log(
        result.settings.MODEL_ENDPOINT_URL
          ? "Next: `pnpm factory up`, then `pnpm factory verify`."
          : "Next: `pnpm factory model-endpoint --url <endpoint URL> --key-file <client key file>`.",
      );
      return 0;
    }
    case "model-endpoint": {
      const url = values.url;
      const keyFile = values["key-file"];
      if (!url || !keyFile) {
        throw new Error("model-endpoint needs --url and --key-file; see `pnpm factory --help`.");
      }
      const result = configureModelEndpoint({
        envFile: ENV_FILE,
        url,
        keyFile: resolve(keyFile),
      });
      const current = settings();
      checkReviewerSecretAccess(current, currentHost());
      console.log(`Model endpoint: ${result.url}.`);
      console.log(
        `Client key copied to ${join(current.FACTORY_STATE_DIR, MODEL_KEY_FILE)} (value not shown).`,
      );
      console.log("Next: `pnpm factory up`, then `pnpm factory verify`.");
      return 0;
    }
    case "up":
      await up();
      return 0;
    case "status": {
      const current = settings();
      console.log(compose(ctx, ["ps", "--all"]));
      const health = await new EveClient(
        `http://127.0.0.1:${current.REVIEWER_PORT}`,
        undefined,
      ).health();
      console.log(`Reviewer health: ${health ?? "unreachable"}; ${modelReport(current)}`);
      return 0;
    }
    case "down":
      settings();
      await composeInteractive(ctx, ["down"]);
      return 0;
    case "verify": {
      const reviewSet = values["review-set"] ?? "all";
      if (!["all", "general", "spec"].includes(reviewSet)) {
        console.error("--review-set is all, general or spec");
        return 2;
      }
      return (await verify(ctx, settings(), {
        restart: values.restart,
        providerFailure: values["provider-failure"],
        review: values.review,
        reviewSet: reviewSet as "all" | "general" | "spec",
        evidenceDir: values.evidence ? resolve(values.evidence) : undefined,
      }))
        ? 0
        : 1;
    }
    case "bridge-verify": {
      const need = (name: "url" | "repo" | "pr" | "webhook-secret-file" | "producer") => {
        const value = values[name];
        if (!value) throw new Error(`bridge-verify needs --${name}; see \`pnpm factory --help\`.`);
        return value;
      };
      const number = (value: string, flag: string): number => {
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`--${flag} must be a positive number.`);
        return Number(value);
      };
      const secret = secretFile(need("webhook-secret-file"), "webhook secret");
      const missedPr = values["missed-pr"];
      if (missedPr && !values["cron-secret-file"]) {
        throw new Error("--missed-pr needs --cron-secret-file with your copy of CRON_SECRET.");
      }
      const team = board({
        ...(values.team ? { team: values.team } : {}),
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
      });
      return (await bridgeAcceptance(
        {
          url: need("url"),
          repository: need("repo"),
          pr: number(need("pr"), "pr"),
          webhookSecret: secret,
          channel: values.channel ?? "review",
          producer: need("producer"),
          waitSeconds: values.wait ? number(values.wait, "wait") : 120,
          ...(values["draft-pr"] ? { draftPr: number(values["draft-pr"], "draft-pr") } : {}),
          ...(values["fork-pr"] ? { forkPr: number(values["fork-pr"], "fork-pr") } : {}),
          ...(values["disallowed-repo"] ? { disallowedRepository: values["disallowed-repo"] } : {}),
          expectSupersession: values["expect-supersession"],
          ...(missedPr
            ? {
                recovery: {
                  url:
                    values["reconcile-url"] ?? new URL(RECONCILE_CRON.path, need("url")).toString(),
                  cronSecret: secretFile(values["cron-secret-file"] ?? "", "cron secret"),
                  missedPr: number(missedPr, "missed-pr"),
                  scheduleWaitSeconds: values["schedule-wait"]
                    ? number(values["schedule-wait"], "schedule-wait")
                    : 660,
                },
              }
            : {}),
          ...(values["repository-access"]
            ? {
                repositoryAccess: {
                  url: new URL("/api/github/repository-access", need("url")).toString(),
                  gatewayUrl: new URL("/api/board-gateway", need("url")).toString(),
                  // The reviewer's own credential, as the reviewer sends it; never printed.
                  key: reviewerBearer(need("url")),
                },
              }
            : {}),
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
        },
        { board: team, reviewerRunning: () => reviewerRunning(), deployedCrons },
      ))
        ? 0
        : 1;
    }
    case "board": {
      const channel =
        values.channel ?? readComposeSettings(ENV_FILE).BOARD_REVIEW_CHANNEL ?? "review";
      const view = boardViewCommand({
        ...(argument ? { view: argument } : {}),
        channel,
        ...(values.team ? { team: values.team } : {}),
        json: values.json,
      });
      const bridgeDir = resolve(ROOT, "apps/github");
      if (!values.team && !existsSync(join(bridgeDir, ".vercel/project.json"))) {
        throw new Error(
          "No board to use: link apps/github to the bridge's Vercel project (`vercel link`) or pass --team.",
        );
      }
      const boardCli = (args: string[], stdout: "inherit" | "pipe") => {
        const run = spawnSync(resolve(import.meta.dirname, "../node_modules/.bin/board"), args, {
          cwd: bridgeDir,
          encoding: "utf8",
          stdio: ["inherit", stdout, "inherit"],
          maxBuffer: BOARD_OUTPUT_MAX_BYTES,
        });
        if (run.error) throw run.error;
        return run;
      };
      if (view.view !== "whoami") {
        // Board answers a channel you may not read as empty or missing, not as refused.
        const whoami = boardCli(
          ["whoami", "--json", ...(values.team ? ["--scope", values.team] : [])],
          "pipe",
        );
        if (whoami.status !== 0) return whoami.status ?? 1;
        if (!canReadChannel(whoami.stdout, channel)) {
          console.error(
            `Board does not let you read ${channel}. Give yourself read access only:\n` +
              `  npx @vercel/board@0.54.0 grants create --user <your Vercel email> --can '${channel}=read'`,
          );
          return 1;
        }
      }
      if (!view.selectsTasks) return boardCli(view.args, "inherit").status ?? 1;
      let failed: number | undefined;
      const open = openTasks((after) => {
        const page = boardCli([...view.args, ...(after ? ["--after", after] : [])], "pipe");
        if (page.status !== 0) {
          failed = page.status ?? 1;
          return JSON.stringify({ tasks: [] });
        }
        return page.stdout;
      });
      if (failed !== undefined) return failed;
      console.log(selectTasks(open, channel, values.json));
      return 0;
    }
    case "bridge-reconcile": {
      if (!values.url || !values["cron-secret-file"]) {
        throw new Error("bridge-reconcile needs --url and --cron-secret-file.");
      }
      const runs = await reconcileOnDemand(
        values.url,
        secretFile(values["cron-secret-file"], "cron secret"),
      );
      for (const run of runs) {
        console.log(`${run.status} ${run.outcome ?? "no answer"}  ${JSON.stringify(run.scan)}`);
        for (const entry of [...run.repositories, ...run.pullRequests]) {
          console.log(`  ${JSON.stringify(entry)}`);
        }
      }
      const passed = runs.every((run) => run.status === 200 && run.outcome === "reconciled");
      console.log(
        passed ? "Reconciled." : "Not everything was reconciled; see the outcomes above.",
      );
      return passed ? 0 : 1;
    }
    case "board-setup": {
      if (values["token-file"] || values["vercel-login"]) {
        throw new Error(
          "board-setup no longer takes a Board credential (--token-file, --vercel-login): the reviewer reaches Board through the bridge's Board gateway as a paired machine (`pnpm factory setup`).",
        );
      }
      if (values.team || values["board-name"]) {
        throw new Error(
          "board-setup no longer takes --team or --board-name: the bridge's Board gateway fixes the board the reviewer works on.",
        );
      }
      if (!values.producer) {
        throw new Error("board-setup needs --producer; see `pnpm factory --help`.");
      }
      const channel = values.channel ?? "review";
      const { trustedProducer, removedBoardToken } = configureBoard({
        envFile: ENV_FILE,
        channel,
        producer: values.producer,
      });
      if (removedBoardToken) {
        console.log("Deleted the old reviewer Board token from the state directory.");
      }
      console.log(
        `Review channel ${channel}; the reviewer trusts tasks by ${trustedProducer} only. Next: \`pnpm factory up\`.`,
      );
      return 0;
    }
    case "bridge-access": {
      if (!values.url) throw new Error("bridge-access needs --url; see `pnpm factory --help`.");
      const current = settings();
      const { url, gatewayUrl, generated, reviewerActor } = configureBridgeAccess({
        envFile: ENV_FILE,
        url: values.url,
        rotate: values.rotate,
        legacyKey: values["legacy-key"],
      });
      const keyPath = join(current.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
      console.log(`Reviewer repository access: ${url}`);
      console.log(
        `Reviewer Board gateway: ${gatewayUrl}; the reviewer writes on Board as ${reviewerActor ?? "<bridge principal>+reviewer"}.`,
      );
      if (generated) {
        console.log(
          `Generated a new legacy reviewer access key in ${keyPath} (value not shown). Store it as the bridge project's sensitive production variable, then redeploy the bridge:\n  vercel env add REVIEWER_ACCESS_KEY production --sensitive < ${keyPath}   (from apps/github)`,
        );
      } else if (hasLegacyKey(current)) {
        console.log(
          `Kept the existing legacy reviewer access key in ${keyPath}; the bridge's REVIEWER_ACCESS_KEY stays valid.`,
        );
      }
      const steps = [
        ...(current.BOARD_TRUSTED_PRODUCER
          ? []
          : ["`pnpm factory board-setup --producer <bridge principal>`"]),
        ...(isPaired(current) || hasLegacyKey(current) || generated
          ? []
          : ["`pnpm factory setup` to pair this machine"]),
        "`pnpm factory up`",
      ];
      console.log(`Next: ${steps.join(", then ")}.`);
      return 0;
    }
    case "board-verify": {
      if (values["fixture-repository"]) {
        const target = resolve(values["fixture-repository"]);
        const fixture = boardVerifyRepository();
        try {
          fixture.writeTo(target);
        } finally {
          fixture.dispose();
        }
        console.log(
          `Wrote board-verify's fixture to ${target}. Push its branches to the enabled acceptance repository and run board-verify, which asks you to open the PR:\n  git -C ${target} push <repository URL> ${BOARD_VERIFY_BRANCHES.base} ${BOARD_VERIFY_BRANCHES.head}`,
        );
        return 0;
      }
      const need = (name: "repo" | "team") => {
        const value = values[name];
        if (!value) throw new Error(`board-verify needs --${name}; see \`pnpm factory --help\`.`);
        return value;
      };
      const current = settings();
      const channel = current.BOARD_REVIEW_CHANNEL;
      const trustedProducer = current.BOARD_TRUSTED_PRODUCER;
      const bridgeUrl = current.GITHUB_BRIDGE_URL;
      if (!channel || !trustedProducer || !bridgeUrl) {
        throw new Error(
          "The reviewer is not set up for Board; run `pnpm factory bridge-access` and `pnpm factory board-setup` first.",
        );
      }
      const fixturesProblem = acceptanceFixturesProblem(
        current.REVIEW_ACCEPTANCE_FIXTURES,
        runningReviewerSetting(ctx, "REVIEW_ACCEPTANCE_FIXTURES"),
      );
      if (fixturesProblem) throw new Error(fixturesProblem);
      const stateFile = (file: string) => join(current.FACTORY_STATE_DIR, file);
      const reviewerKey = reviewerBearer(bridgeUrl);
      const secrets: Record<string, string> = {};
      for (const [label, file] of [
        ["model endpoint key", MODEL_KEY_FILE],
        ["reviewer operator key", SECRET_FILES.reviewerEveKey],
        ["reviewer access key", BRIDGE_KEY_FILE],
        ["agent key", AGENT_KEY_FILE],
      ] as const) {
        const path = stateFile(file);
        const value = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
        if (value) secrets[label] = value;
      }
      const operator = board({
        team: need("team"),
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
      }).as(null);
      return (await boardAcceptance(
        {
          bridgeUrl,
          reviewerKey,
          channel,
          trustedProducer,
          repository: need("repo"),
          idleSeconds: values.idle ? Number(values.idle) : 90,
          waitSeconds: values.wait ? Number(values.wait) : 600,
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
        },
        { operator, reviewer: dockerReviewer(ctx), secrets },
      ))
        ? 0
        : 1;
    }
    case "publication-verify": {
      const need = (name: "url" | "repo" | "pr" | "producer" | "reviewer-actor") => {
        const value = values[name];
        if (!value) {
          throw new Error(`publication-verify needs --${name}; see \`pnpm factory --help\`.`);
        }
        return value;
      };
      const number = (value: string, flag: string): number => {
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`--${flag} must be a positive number.`);
        return Number(value);
      };
      if (values.recovery && !values["cron-secret-file"]) {
        throw new Error("--recovery needs --cron-secret-file with your copy of CRON_SECRET.");
      }
      const team = board({
        ...(values.team ? { team: values.team } : {}),
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
      });
      return (await publicationAcceptance(
        {
          url: need("url"),
          repository: need("repo"),
          pr: number(need("pr"), "pr"),
          channel: values.channel ?? "review",
          producer: need("producer"),
          reviewerActor: need("reviewer-actor"),
          waitSeconds: values.wait ? number(values.wait, "wait") : 900,
          deniedWaitSeconds: values["denied-wait"]
            ? number(values["denied-wait"], "denied-wait")
            : 60,
          ...(values["github-token-file"]
            ? { githubToken: secretFile(values["github-token-file"], "GitHub read token") }
            : {}),
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
          ...(values.recovery
            ? {
                recovery: {
                  cronSecret: secretFile(values["cron-secret-file"] ?? "", "cron secret"),
                  scheduleWaitSeconds: values["schedule-wait"]
                    ? number(values["schedule-wait"], "schedule-wait")
                    : 660,
                },
              }
            : {}),
        },
        { board: team, deployedCrons },
      ))
        ? 0
        : 1;
    }
    case "journey-verify": {
      const need = (
        name: "url" | "repo" | "webhook-secret-file" | "producer" | "reviewer-actor" | "general-pr",
      ) => {
        const value = values[name];
        if (!value) throw new Error(`journey-verify needs --${name}; see \`pnpm factory --help\`.`);
        return value;
      };
      const number = (value: string, flag: string): number => {
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`--${flag} must be a positive number.`);
        return Number(value);
      };
      const optional = (flag: "spec-pr" | "incomplete-pr" | "fork-pr") => {
        const value = values[flag];
        return value ? number(value, flag) : undefined;
      };
      const team = board({
        ...(values.team ? { team: values.team } : {}),
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
      });
      const [specPr, incompletePr, forkPr] = [
        optional("spec-pr"),
        optional("incomplete-pr"),
        optional("fork-pr"),
      ];
      const outcome = await journeyAcceptance(
        {
          kind: "deployed",
          url: need("url"),
          repository: need("repo"),
          webhookSecret: secretFile(need("webhook-secret-file"), "webhook secret"),
          producer: need("producer"),
          reviewerActor: need("reviewer-actor"),
          channel: values.channel ?? "review",
          ...(values.team ? { team: values.team } : {}),
          ...(values["board-name"] ? { boardName: values["board-name"] } : {}),
          generalPr: number(need("general-pr"), "general-pr"),
          ...(specPr ? { specPr } : {}),
          ...(incompletePr ? { incompletePr } : {}),
          ...(forkPr ? { forkPr } : {}),
          ...(values["disallowed-repo"] ? { disallowedRepository: values["disallowed-repo"] } : {}),
          ...(values["repository-access"]
            ? {
                repositoryAccess: {
                  url: new URL("/api/github/repository-access", need("url")).toString(),
                  gatewayUrl: new URL("/api/board-gateway", need("url")).toString(),
                  // The reviewer's own credential, as the reviewer sends it; never printed.
                  key: reviewerBearer(need("url")),
                },
              }
            : {}),
          intakeWaitSeconds: values["intake-wait"]
            ? number(values["intake-wait"], "intake-wait")
            : 120,
          waitSeconds: values.wait ? number(values.wait, "wait") : 1800,
          deniedWaitSeconds: values["denied-wait"]
            ? number(values["denied-wait"], "denied-wait")
            : 60,
          ...(values["github-token-file"]
            ? { githubToken: secretFile(values["github-token-file"], "GitHub read token") }
            : {}),
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
        },
        {
          board: team,
          reviewerRunning,
          startReviewer: up,
          reviewerSettings,
          composeServices: () => {
            try {
              return compose(ctx, ["config", "--services"]).split("\n").filter(Boolean);
            } catch {
              return null;
            }
          },
          readEvidence: (path) => {
            try {
              return JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));
            } catch {
              return null;
            }
          },
          deployedCrons,
        },
      );
      return outcome === "PASS" ? 0 : 1;
    }
    case "pair": {
      if (argument === "create") {
        const name = machineName(values.name, "pair create --name");
        const roles = agentRolesOf(values.agents);
        const adminSecret = readAdminSecret(
          values["admin-secret-file"] ?? DEFAULT_ADMIN_SECRET_FILE,
        );
        const { code, expiresAt } = await createPairingCode({
          bridgeUrl: bridgeOrigin(values.url),
          adminSecret,
          name,
          roles,
        });
        // The one secret the factory prints: to the operator who made it, for one machine, once.
        console.log(`Pairing code for ${name} as ${roles.join(", ")}: ${code}`);
        console.log(`Valid once, until ${expiresAt}.`);
        console.log(
          `On the machine, run \`pnpm factory setup --name ${name}\` and type the code when asked.`,
        );
        return 0;
      }
      if (argument === "rotate") {
        const current = settings();
        if (!isPaired(current)) {
          throw new Error("This machine is not paired; run `pnpm factory setup` to pair it.");
        }
        const keyFile = join(current.FACTORY_STATE_DIR, AGENT_KEY_FILE);
        const { pem, agent, previous } = await rotateMachineKey({
          bridgeUrl: bridgeOrigin(values.url),
          pem: readFileSync(keyFile, "utf8"),
        });
        storeAgentKey(current.FACTORY_STATE_DIR, pem);
        console.log(
          `Rotated ${agent.name}: key ${previous} is ended, key ${agent.fingerprint} is paired as ${agent.roles.join(", ")}.`,
        );
        console.log(
          reviewerRunning()
            ? "Restart the reviewer so it reads the new key: `pnpm factory down && pnpm factory up`."
            : "The reviewer uses the new key at its next `pnpm factory up`.",
        );
        return 0;
      }
      console.error("pair takes create or rotate; see `pnpm factory --help`.");
      return 2;
    }
    case "agents": {
      if (argument === "revoke") {
        const name = machineName(positionals[2], "agents revoke");
        const bridgeUrl = bridgeOrigin(values.url);
        const adminSecret = readAdminSecret(
          values["admin-secret-file"] ?? DEFAULT_ADMIN_SECRET_FILE,
        );
        const { revoked } = await revokeAgent({ bridgeUrl, adminSecret, name });
        console.log(
          `Revoked ${name}: key ${revoked.join(", ")}. Its session tokens stop working within 15 minutes.`,
        );
        return 0;
      }
      if (argument) {
        console.error("agents takes no argument or revoke <name>; see `pnpm factory --help`.");
        return 2;
      }
      const bridgeUrl = bridgeOrigin(values.url);
      const adminFile = values["admin-secret-file"] ?? DEFAULT_ADMIN_SECRET_FILE;
      let bearer: string;
      if (values["admin-secret-file"] || existsSync(adminFile)) {
        bearer = readAdminSecret(adminFile);
      } else {
        const current = settings();
        if (!isPaired(current)) {
          throw new Error(
            `No admin secret at ${adminFile} and this machine is not paired: pass --admin-secret-file, or run \`pnpm factory setup\`.`,
          );
        }
        bearer = await agentSession({
          bridgeUrl,
          keyFile: join(current.FACTORY_STATE_DIR, AGENT_KEY_FILE),
          role: "reviewer",
        }).token();
      }
      const agents = await listAgents({ bridgeUrl, bearer });
      console.log(values.json ? JSON.stringify({ agents }, null, 2) : agentsTable(agents));
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
