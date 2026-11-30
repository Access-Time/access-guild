import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RECONCILE_CRON } from "@access-guild/github/reconcile-schedule";
import { board } from "@vercel/board";
import { boardAcceptance, dockerReviewer } from "./board-acceptance.ts";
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
import { BOARD_VERIFY_BRANCHES, boardVerifyRepository } from "./review-acceptance.ts";
import {
  BRIDGE_KEY_FILE,
  bootstrapState,
  type ComposeSettings,
  checkReviewerSecretAccess,
  checkReviewerStartable,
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
  up             Build and start proxy + reviewer, wait until ready. Needs
                 \`pnpm factory bridge-access\` first (bridge URL and reviewer access key).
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
                 an on-demand run duplicates nothing. --repository-access claims the task as
                 the reviewer through the bridge's Board gateway with the reviewer's key (from
                 the state directory) and checks, while it is claimed, that the bridge grants
                 that key a read-only token scoped to the task's repository that reads the
                 pinned head, cannot write or see --disallowed-repo, and is refused after release.
                 Uses your Vercel login for Board; never prints the webhook or cron secret,
                 the reviewer access key or a granted token.
  bridge-reconcile --url URL --cron-secret-file PATH
                 Runs the deployed bridge's reconciliation now over every enabled repository's
                 open PRs (when enabling or recovering the bridge) and prints each outcome.
  board-setup --producer PRINCIPAL [--channel review]
                 Points the reviewer's Board worker at the review channel and the bridge
                 producer actor it trusts (<PRINCIPAL>+github-bridge, PRINCIPAL being the
                 bridge's production principal). Non-secret settings only: the reviewer
                 reaches Board through the bridge's Board gateway with its reviewer access
                 key, so an old reviewer Board token in the state directory is deleted.
                 Run \`pnpm factory up\` afterwards.
  bridge-access --url https://<bridge production domain> [--rotate]
                 Points the reviewer at the deployed bridge: its repository-access route and
                 its Board gateway (/api/board), both from this one URL. Generates the
                 reviewer access key in the state directory once (--rotate replaces it).
                 The key is never printed: store the same file as the bridge project's
                 sensitive REVIEWER_ACCESS_KEY (see README), then \`pnpm factory up\`.
  board-verify --team SLUG [--board-name NAME] --repo OWNER/NAME --pr N
               --webhook-secret-file PATH --requester LOGIN [--requester-id N]
               [--idle SECONDS] [--wait SECONDS] [--evidence DIR]
  board-verify --fixture-repository DIR
                 Hosted acceptance of the reviewer's Board lifecycle through the deployed
                 bridge. The bridge admits every trusted task from a signed synthetic
                 \`@reviewer review\` comment by --requester (write access) on the acceptance
                 PR, which must be open between board-verify's fixture branches
                 (--fixture-repository writes them for you to push). Each task is reviewed with
                 real analysis from the fixture staged under the bridge's request id. Checks
                 zero idle inference, work by other principals left unclaimed, the completed
                 task and its accepted report, the Board gateway's refusals (task creation,
                 top-level post, edit, label change, another channel), claim loss, ownership
                 and recovery (the reviewer is stopped, killed and restarted). Stand-ins of
                 the reviewer act through the gateway with the reviewer access key. Your
                 Vercel login observes, cancels and reopens. --wait defaults to 600.`;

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

/** Reads an operator-held secret file without ever printing it. */
/** A GitHub account's numeric ID, from GitHub's public API. */
async function githubUserId(login: string): Promise<string> {
  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "access-guild-board-verify" },
  });
  const id = response.ok ? ((await response.json()) as { id?: number }).id : undefined;
  if (!id) throw new Error(`GitHub has no account ${login}; pass --requester-id.`);
  return String(id);
}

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
      requester: { type: "string" },
      "requester-id": { type: "string" },
      "fixture-repository": { type: "string" },
      idle: { type: "string" },
      rotate: { type: "boolean", default: false },
      "repository-access": { type: "boolean", default: false },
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
    case "up": {
      const current = settings();
      checkReviewerStartable(current);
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
      return 0;
    }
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
                  gatewayUrl: new URL("/api/board", need("url")).toString(),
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
      if (values["token-file"] || values["vercel-login"]) {
        throw new Error(
          "board-setup no longer takes a Board credential (--token-file, --vercel-login): the reviewer reaches Board through the bridge's Board gateway with its reviewer access key (`pnpm factory bridge-access`).",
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
      });
      const keyPath = join(current.FACTORY_STATE_DIR, BRIDGE_KEY_FILE);
      console.log(`Reviewer repository access: ${url}`);
      console.log(
        `Reviewer Board gateway: ${gatewayUrl}; the reviewer writes on Board as ${reviewerActor ?? "<bridge principal>+reviewer"}.`,
      );
      console.log(
        generated
          ? `Generated a new reviewer access key in ${keyPath} (value not shown). Store it as the bridge project's sensitive production variable, then redeploy the bridge:\n  vercel env add REVIEWER_ACCESS_KEY production --sensitive < ${keyPath}   (from apps/github)`
          : `Kept the existing reviewer access key in ${keyPath}; the bridge's REVIEWER_ACCESS_KEY stays valid.`,
      );
      console.log(
        current.BOARD_TRUSTED_PRODUCER
          ? "Next: `pnpm factory up`."
          : "Next: `pnpm factory board-setup --producer <bridge principal>`, then `pnpm factory up`.",
      );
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
          `Wrote board-verify's fixture to ${target}. Push its branches to the enabled acceptance repository and open a PR from ${BOARD_VERIFY_BRANCHES.head} into ${BOARD_VERIFY_BRANCHES.base}:\n  git -C ${target} push <repository URL> ${BOARD_VERIFY_BRANCHES.base} ${BOARD_VERIFY_BRANCHES.head}\n  gh pr create --repo OWNER/NAME --base ${BOARD_VERIFY_BRANCHES.base} --head ${BOARD_VERIFY_BRANCHES.head} --title "board-verify fixture" --body "Acceptance fixture; keep it open."`,
        );
        return 0;
      }
      const need = (name: "repo" | "pr" | "webhook-secret-file" | "requester" | "team") => {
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
      const login = need("requester");
      const requesterId = values["requester-id"] ?? (await githubUserId(login));
      if (!/^[1-9]\d*$/.test(requesterId)) throw new Error("--requester-id must be a number.");
      const stateFile = (file: string) => join(current.FACTORY_STATE_DIR, file);
      const reviewerKey = secretFile(
        stateFile(BRIDGE_KEY_FILE),
        "reviewer access key (run `pnpm factory bridge-access`)",
      );
      const webhookSecret = secretFile(need("webhook-secret-file"), "webhook secret");
      const secrets: Record<string, string> = {
        "reviewer access key": reviewerKey,
        "webhook secret": webhookSecret,
      };
      for (const [label, file] of [
        ["proxy client key", SECRET_FILES.reviewerProxyKey],
        ["reviewer operator key", SECRET_FILES.reviewerEveKey],
      ] as const) {
        const value = readFileSync(stateFile(file), "utf8").trim();
        if (value) secrets[label] = value;
      }
      const operator = board({
        team: need("team"),
        ...(values["board-name"] ? { name: values["board-name"], ensure: false } : {}),
      }).as(null);
      return (await boardAcceptance(
        {
          bridgeUrl,
          webhookSecret,
          reviewerKey,
          channel,
          trustedProducer,
          repository: need("repo"),
          pr: Number(need("pr")),
          requester: { login, id: Number(requesterId) },
          idleSeconds: values.idle ? Number(values.idle) : 90,
          waitSeconds: values.wait ? Number(values.wait) : 600,
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
        },
        { operator, reviewer: dockerReviewer(ctx), secrets },
      ))
        ? 0
        : 1;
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
