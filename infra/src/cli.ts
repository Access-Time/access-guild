import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RECONCILE_CRON } from "@access-guild/github/reconcile-schedule";
import { board } from "@vercel/board";
import { boardAcceptance } from "./board-acceptance.ts";
import { bridgeAcceptance, reconcileOnDemand } from "./bridge-acceptance.ts";
import {
  checkReviewerVolumeOwnership,
  compose,
  composeInteractive,
  type DockerContext,
  docker,
  runningReviewerModel,
  volumeExists,
} from "./docker.ts";
import { EveClient } from "./eve-client.ts";
import {
  applyRetention,
  describeEvent,
  describeSession,
  listSessions,
  showSessions,
} from "./evidence.ts";
import { journeyAcceptance } from "./journey-acceptance.ts";
import { publicationAcceptance } from "./publication-acceptance.ts";
import {
  BOARD_TOKEN_FILE,
  BRIDGE_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  checkReviewerSecretAccess,
  configureBoard,
  configureBridgeAccess,
  currentHost,
  loadComposeSettings,
  readComposeSettings,
  SECRET_FILES,
} from "./state.ts";
import { verify } from "./verify.ts";

const USAGE = `Usage: pnpm factory <command> [options]

  bootstrap [--proxy-auth-volume NAME] [--model ID] [--port N] [--state-dir DIR]
            [--retention-days N]
                 Provision local credentials and Compose settings (idempotent).
                 Local diagnostic retention defaults to 30 days.
  login codex    Interactive provider device login inside the proxy (operator TTY).
  up             Build and start proxy + reviewer, wait until ready.
  status         Show service state and reviewer health.
  down           Stop services. Never removes volumes or credentials.
  sessions [--attempt REF]
                 List reviewer sessions from local diagnostic evidence.
  inspect <session-or-attempt> [--json] [--stream]
                 Show the evidence of a session, or of every session linked to a
                 review attempt (lifecycle, model runs, tool calls, replies,
                 classified failures). --stream also replays Eve's own stored
                 session event stream (needs the running reviewer).
  prune          Apply the configured local diagnostic retention now.
                 sessions, inspect and prune work while the reviewer is stopped.
  verify [--restart] [--provider-failure] [--retention] [--review [--review-set all|general|spec]]
         [--evidence DIR]
                 Real acceptance: rejected credentials, authenticated Eve turn
                 through the proxy, diagnostic evidence, hardening and secret checks.
                 --review: real-model general review of synthetic fixture PRs (known
                 defects found, unreadable code INCOMPLETE, fresh attempts), the resolved
                 and offered tool inventory, and denied capabilities; then Spec review
                 evaluations against a broad two-phase spec (Standards PASS/Spec FAIL and
                 the reverse, narrow scope with notes only, unusable sources, a truncated
                 spec), each with contract checks and a semantic evaluation recorded apart.
                 --review-set general|spec runs only one of the two groups.
  bridge-verify --url URL --repo OWNER/NAME --pr N --webhook-secret-file PATH
                --producer PRINCIPAL [--channel NAME] [--board-name NAME] [--team SLUG]
                [--wait SECONDS] [--draft-pr N] [--fork-pr N] [--disallowed-repo OWNER/NAME]
                [--expect-supersession] [--manual [--read-only-caller LOGIN]] [--repository-access]
                [--missed-pr N --cron-secret-file PATH [--reconcile-url URL]
                 [--schedule-wait SECONDS]] [--evidence DIR]
                 Hosted acceptance of the deployed GitHub bridge: finds the task GitHub's own
                 delivery admitted for the PR's current head, checks its producer and contract,
                 that older heads' tasks are superseded (--expect-supersession: after you pushed
                 a commit to the PR), sends unsigned, tampered and replayed deliveries (each
                 signed one that admits or finds a task must answer within GitHub's 10 s
                 deadline), and claims then releases the task. --manual also checks the task a write-access
                 \`@reviewer review\` comment on the PR admitted, its replay, an unrelated
                 comment and a read-only caller's refused command. --missed-pr checks recovery
                 of a PR opened while the App's webhook was inactive: the five-minute schedule
                 registered on the deployment admitted it, unauthenticated runs are refused, and
                 an on-demand run duplicates nothing. --repository-access checks, while the
                 task is claimed, that the bridge grants the reviewer's key (from the state
                 directory) a read-only token scoped to the task's repository that reads the
                 pinned head, cannot write or see --disallowed-repo, and is refused after release.
                 Uses your Vercel login for Board; never prints the webhook or cron secret,
                 the reviewer access key or a granted token.
  bridge-reconcile --url URL --cron-secret-file PATH
                 Runs the deployed bridge's reconciliation now over every enabled repository's
                 open PRs (when enabling or recovering the bridge) and prints each outcome.
  board-setup --team SLUG --producer PRINCIPAL [--channel review] [--board-name NAME]
              (--token-file PATH | --vercel-login)
                 Points the reviewer's Board worker at the review channel and the trusted
                 bridge producer, and stores its Board credential in the state directory
                 (checked against Board first; never printed). --vercel-login copies your
                 Vercel CLI login: your whole account in the reviewer, so prefer a dedicated
                 team-scoped token. Run \`pnpm factory up\` afterwards.
  bridge-access --url https://<bridge production domain> [--rotate]
                 Points the reviewer at the bridge's repository-access route and generates
                 its reviewer access key in the state directory once (--rotate replaces it).
                 The key is never printed: store the same file as the bridge project's
                 sensitive REVIEWER_ACCESS_KEY (see README), then \`pnpm factory up\`.
  board-verify [--producer-profile NAME] [--idle SECONDS] [--wait SECONDS] [--evidence DIR]
                 Hosted acceptance of the reviewer's Board lifecycle with your Vercel login:
                 zero idle inference, untrusted, mislabelled, wrong-channel and directly
                 referenced tasks left unclaimed, and a trusted task claimed, reviewed in a
                 fresh Eve session and completed with an accepted report. Each trusted task
                 reviews a synthetic fixture PR the run stages in the reviewer (no bridge
                 needed), with real analysis; --wait defaults to 600. Needs BOARD_TRUSTED_PRODUCER
                 to be your own \`<principal>+<profile>\` actor for the run (see README).
  publication-verify --url https://<bridge production domain> --repo OWNER/NAME --pr N
                --producer PRINCIPAL --reviewer-actor ACTOR [--channel NAME] [--board-name NAME]
                [--team SLUG] [--wait SECONDS] [--denied-wait SECONDS]
                [--github-token-file PATH] [--evidence DIR]
                [--recovery --cron-secret-file PATH [--schedule-wait SECONDS]]
                 Hosted acceptance of review publication with your Vercel login, the deployed
                 bridge and the running reviewer: the publication watcher registered through the
                 bridge's Board route, the PR's current-head task completed by the reviewer and
                 published as one COMMENT review on the reviewed commit (marker, verdict,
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
                [--fork-pr N] [--manual [--read-only-caller LOGIN]] [--repository-access]
                [--intake-wait SECONDS] [--wait SECONDS] [--denied-wait SECONDS]
                [--github-token-file PATH] [--evidence DIR]
                 The complete deployed review journey on a controlled repository's seeded PRs,
                 composing bridge-verify (with the reviewer stopped) and publication-verify (after
                 starting it): signed intake, real Eve review, accepted completion, COMMENT review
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
    return `reviewer not running (selected local-proxy/${current.REVIEWER_MODEL})`;
  }
  if (running === null) {
    return "running reviewer image predates the model label; run `pnpm factory up` to rebuild";
  }
  const mismatch =
    running === current.REVIEWER_MODEL
      ? ""
      : `; .env selects local-proxy/${current.REVIEWER_MODEL}, run \`pnpm factory up\` to rebuild`;
  return `model local-proxy/${running}${mismatch}`;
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

/** A fetch that sends `token` as a Bearer credential to Vercel's API. */
function bearerFetch(token: string): typeof fetch {
  return (input, init = {}) => {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : {}));
    headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
}

/** The token of your Vercel CLI login, read from its auth file and never printed. */
function vercelLoginToken(): string {
  const file =
    process.platform === "darwin"
      ? join(homedir(), "Library/Application Support/com.vercel.cli/auth.json")
      : join(
          process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"),
          "com.vercel.cli/auth.json",
        );
  let token: unknown;
  try {
    token = (JSON.parse(readFileSync(file, "utf8")) as { token?: unknown }).token;
  } catch {
    throw new Error(
      `No Vercel CLI login found at ${file}; run \`vercel login\` or pass --token-file.`,
    );
  }
  if (typeof token !== "string" || !token) {
    throw new Error(
      "The Vercel CLI login holds no token; run `vercel login` or pass --token-file.",
    );
  }
  return token;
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

/** Builds and starts proxy + reviewer and waits until ready; answers the running model. */
async function up(): Promise<string> {
  const current = settings();
  if (
    ![BOARD_TOKEN_FILE, BRIDGE_KEY_FILE].every((file) =>
      existsSync(join(current.FACTORY_STATE_DIR, file)),
    )
  ) {
    throw new Error(
      "The state directory predates the reviewer's Board credential or bridge access key: run `pnpm factory bootstrap` (keeps existing credentials), then `pnpm factory up`.",
    );
  }
  checkReviewerSecretAccess(current, currentHost());
  checkReviewerVolumeOwnership(ctx, current.REVIEWER_UID, current.REVIEWER_GID);
  await composeInteractive(ctx, ["up", "-d", "--build", "--wait"]);
  await new EveClient(`http://127.0.0.1:${current.REVIEWER_PORT}`, undefined).waitReady();
  const running = runningReviewerModel(ctx);
  if (running !== current.REVIEWER_MODEL) {
    throw new Error(
      `Reviewer runs ${running ? `local-proxy/${running}` : "no labelled reviewer image"} but .env selects local-proxy/${current.REVIEWER_MODEL}; check the build output and run \`pnpm factory up\` again.`,
    );
  }
  console.log(
    `Reviewer ready at http://127.0.0.1:${current.REVIEWER_PORT} (model local-proxy/${running}).`,
  );
  return running;
}

/** The reviewer's non-secret Board and bridge settings from `.env`. */
function reviewerSettings(): Record<string, string | undefined> {
  const env = readComposeSettings(ENV_FILE);
  return {
    BOARD_TEAM: env.BOARD_TEAM,
    BOARD_NAME: env.BOARD_NAME,
    BOARD_REVIEW_CHANNEL: env.BOARD_REVIEW_CHANNEL,
    BOARD_TRUSTED_PRODUCER: env.BOARD_TRUSTED_PRODUCER,
    GITHUB_BRIDGE_URL: env.GITHUB_BRIDGE_URL,
  };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "proxy-auth-volume": { type: "string" },
      model: { type: "string" },
      port: { type: "string" },
      "state-dir": { type: "string" },
      restart: { type: "boolean", default: false },
      "provider-failure": { type: "boolean", default: false },
      retention: { type: "boolean", default: false },
      review: { type: "boolean", default: false },
      "review-set": { type: "string" },
      "retention-days": { type: "string" },
      attempt: { type: "string" },
      json: { type: "boolean", default: false },
      stream: { type: "boolean", default: false },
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
      manual: { type: "boolean", default: false },
      "read-only-caller": { type: "string" },
      "missed-pr": { type: "string" },
      "cron-secret-file": { type: "string" },
      "reconcile-url": { type: "string" },
      "schedule-wait": { type: "string" },
      "token-file": { type: "string" },
      "vercel-login": { type: "boolean", default: false },
      "producer-profile": { type: "string" },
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
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }

  switch (command) {
    case "bootstrap": {
      const previous = readComposeSettings(ENV_FILE);
      const result = bootstrapState({
        stateDir: resolve(
          values["state-dir"] ?? previous.FACTORY_STATE_DIR ?? resolve(ROOT, ".state"),
        ),
        envFile: ENV_FILE,
        ...(values["proxy-auth-volume"] ? { proxyAuthVolume: values["proxy-auth-volume"] } : {}),
        ...(values.model ? { reviewerModel: values.model } : {}),
        ...(values.port ? { reviewerPort: values.port } : {}),
        ...(values["retention-days"] ? { retentionDays: values["retention-days"] } : {}),
      });
      checkReviewerSecretAccess(result.settings, currentHost());
      checkReviewerVolumeOwnership(ctx, result.settings.REVIEWER_UID, result.settings.REVIEWER_GID);
      const volume = result.settings.PROXY_AUTH_VOLUME;
      const reused = volumeExists(volume);
      if (!reused) docker(ctx, ["volume", "create", volume]);
      console.log(
        `${result.created ? "Created" : "Kept existing"} credentials in ${result.stateDir} (values not shown).`,
      );
      console.log(
        `Proxy auth volume: ${volume} (${reused ? "existing, reused" : "created, empty"}).`,
      );
      console.log(
        `Settings written to ${result.envFile} (local diagnostic retention ${result.settings.DIAGNOSTIC_RETENTION_DAYS} days).`,
      );
      console.log(
        reused
          ? "Next: `pnpm factory up`, then `pnpm factory verify`."
          : "Next: `pnpm factory login codex` in your terminal, then `pnpm factory up`.",
      );
      return 0;
    }
    case "login": {
      if (argument !== "codex") throw new Error("Only `login codex` (device login) is supported.");
      if (!process.stdin.isTTY)
        throw new Error("Run login directly in your terminal; it needs a TTY.");
      settings();
      await composeInteractive(ctx, ["up", "-d", "proxy"]);
      console.log("Open the printed URL and enter the code. Credentials stay in the proxy volume.");
      await composeInteractive(ctx, [
        "exec",
        "proxy",
        "/CLIProxyAPI/CLIProxyAPI",
        "-no-browser",
        "--codex-device-login",
      ]);
      console.log(
        "Login finished. Login alone does not prove inference: run `pnpm factory verify`.",
      );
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
    case "sessions": {
      settings();
      const sessions = listSessions(ctx).filter(
        (session) => values.attempt === undefined || session.attempt === values.attempt,
      );
      if (values.json) console.log(JSON.stringify(sessions, null, 2));
      else for (const session of sessions) console.log(describeSession(session));
      if (!values.json) console.log(`${sessions.length} session(s) with local evidence.`);
      return 0;
    }
    case "inspect": {
      const current = settings();
      if (!argument) throw new Error("Usage: pnpm factory inspect <session-or-attempt>");
      const found = showSessions(ctx, argument);
      if (values.json) console.log(JSON.stringify(found, null, 2));
      else if (found.length > 1) console.log(`${found.length} sessions linked to ${argument}.`);
      for (const { session, events } of found) {
        if (!values.json) {
          console.log(describeSession(session));
          for (const failure of session.failures) {
            console.log(`failure  ${failure.category}  ${failure.name}: ${failure.message}`);
          }
          for (const event of events) console.log(describeEvent(event));
        }
        if (values.stream) {
          const key = readFileSync(
            join(current.FACTORY_STATE_DIR, SECRET_FILES.reviewerEveKey),
            "utf8",
          ).trim();
          console.log(`--- Eve session stream ${session.sessionId}`);
          await new EveClient(`http://127.0.0.1:${current.REVIEWER_PORT}`, `Bearer ${key}`).replay(
            session.sessionId,
            (line) => console.log(line),
          );
        }
      }
      return 0;
    }
    case "prune": {
      const report = applyRetention(ctx, settings().DIAGNOSTIC_RETENTION_DAYS);
      console.log(
        `Local diagnostic retention ${report.retentionDays} days: removed ${report.removed.length} expired session(s) (${report.abandoned.length} abandoned unsettled), kept ${report.kept}.`,
      );
      for (const sessionId of report.removed) {
        console.log(
          `removed ${sessionId}${report.abandoned.includes(sessionId) ? " (abandoned)" : ""}`,
        );
      }
      return 0;
    }
    case "verify": {
      const reviewSet = values["review-set"] ?? "all";
      if (!["all", "general", "spec"].includes(reviewSet)) {
        console.error("--review-set is all, general or spec");
        return 2;
      }
      return (await verify(ctx, settings(), {
        restart: values.restart,
        providerFailure: values["provider-failure"],
        retention: values.retention,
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
          manual: values.manual,
          ...(values["read-only-caller"] ? { readOnlyCaller: values["read-only-caller"] } : {}),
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
                  // The reviewer's own key, as the reviewer sends it; read here, never printed.
                  key: secretFile(
                    join(settings().FACTORY_STATE_DIR, BRIDGE_KEY_FILE),
                    "reviewer access key (run `pnpm factory bridge-access`)",
                  ),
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
      if (!values.team || !values.producer) {
        throw new Error("board-setup needs --team and --producer; see `pnpm factory --help`.");
      }
      if (!!values["token-file"] === values["vercel-login"]) {
        throw new Error("board-setup needs exactly one of --token-file and --vercel-login.");
      }
      const token = values["token-file"]
        ? secretFile(values["token-file"], "Board credential")
        : vercelLoginToken();
      const reviewer = board({
        team: values.team,
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
        fetch: bearerFetch(token),
      }).as("reviewer");
      const me = await reviewer.me();
      configureBoard({
        envFile: ENV_FILE,
        team: values.team,
        channel: values.channel ?? "review",
        producer: values.producer,
        token,
        ...(values["board-name"] ? { boardName: values["board-name"] } : {}),
      });
      console.log(
        `Board credential accepted: the reviewer writes as ${me.actor} (value not shown).`,
      );
      console.log(
        `Review channel ${values.channel ?? "review"}; trusted producer ${values.producer}. Next: \`pnpm factory up\`.`,
      );
      return 0;
    }
    case "bridge-access": {
      if (!values.url) throw new Error("bridge-access needs --url; see `pnpm factory --help`.");
      const current = settings();
      const { url, generated } = configureBridgeAccess({
        envFile: ENV_FILE,
        url: values.url,
        rotate: values.rotate,
      });
      const keyPath = join(current.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
      console.log(`Reviewer repository access: ${url}`);
      console.log(
        generated
          ? `Generated a new reviewer access key in ${keyPath} (value not shown). Store it as the bridge project's sensitive production variable, then redeploy the bridge:\n  vercel env add REVIEWER_ACCESS_KEY production --sensitive < ${keyPath}   (from apps/github)`
          : `Kept the existing reviewer access key in ${keyPath}; the bridge's REVIEWER_ACCESS_KEY stays valid.`,
      );
      console.log("Next: `pnpm factory up`.");
      return 0;
    }
    case "board-verify": {
      const current = settings();
      return (await boardAcceptance(ctx, current, {
        producerProfile: values["producer-profile"],
        idleSeconds: values.idle ? Number(values.idle) : 90,
        waitSeconds: values.wait ? Number(values.wait) : 600,
        ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
      }))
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
          manual: values.manual,
          ...(values["read-only-caller"] ? { readOnlyCaller: values["read-only-caller"] } : {}),
          ...(values["repository-access"]
            ? {
                repositoryAccess: {
                  url: new URL("/api/github/repository-access", need("url")).toString(),
                  // The reviewer's own key, as the reviewer sends it; read here, never printed.
                  key: secretFile(
                    join(settings().FACTORY_STATE_DIR, BRIDGE_KEY_FILE),
                    "reviewer access key (run `pnpm factory bridge-access`)",
                  ),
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
          sessionsForAttempt: (attempt) => {
            try {
              return listSessions(ctx)
                .filter((session) => session.attempt === attempt)
                .map((session) => session.sessionId);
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
