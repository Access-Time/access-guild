import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { board } from "@vercel/board";
import { bridgeAcceptance } from "./bridge-acceptance.ts";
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
import {
  bootstrapState,
  type ComposeSettings,
  checkReviewerSecretAccess,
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
  verify [--restart] [--provider-failure] [--retention] [--evidence DIR]
                 Real acceptance: rejected credentials, authenticated Eve turn
                 through the proxy, diagnostic evidence, hardening and secret checks.
  bridge-verify --url URL --repo OWNER/NAME --pr N --webhook-secret-file PATH
                --producer PRINCIPAL [--channel NAME] [--board-name NAME] [--team SLUG]
                [--wait SECONDS] [--draft-pr N] [--fork-pr N] [--disallowed-repo OWNER/NAME]
                [--expect-supersession] [--manual [--read-only-caller LOGIN]] [--evidence DIR]
                 Hosted acceptance of the deployed GitHub bridge: finds the task GitHub's own
                 delivery admitted for the PR's current head, checks its producer and contract,
                 that older heads' tasks are superseded (--expect-supersession: after you pushed
                 a commit to the PR), sends unsigned, tampered and replayed deliveries, and
                 claims then releases the task. --manual also checks the task a write-access
                 \`@reviewer review\` comment on the PR admitted, its replay, an unrelated
                 comment and a read-only caller's refused command. Uses your Vercel login for
                 Board; never prints the webhook secret.`;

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
    case "verify":
      return (await verify(ctx, settings(), {
        restart: values.restart,
        providerFailure: values["provider-failure"],
        retention: values.retention,
        evidenceDir: values.evidence ? resolve(values.evidence) : undefined,
      }))
        ? 0
        : 1;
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
      const secret = readFileSync(resolve(need("webhook-secret-file")), "utf8").trim();
      if (!secret) throw new Error("The webhook secret file is empty.");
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
          ...(values.evidence ? { evidenceDir: resolve(values.evidence) } : {}),
        },
        { board: team, reviewerRunning: () => reviewerRunning() },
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
