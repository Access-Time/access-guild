import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { compose, composeInteractive, type DockerContext, docker, volumeExists } from "./docker.ts";
import { EveClient } from "./eve-client.ts";
import {
  applyRetention,
  describeEvent,
  describeSession,
  listSessions,
  showSession,
} from "./evidence.ts";
import {
  bootstrapState,
  type ComposeSettings,
  DEFAULT_RETENTION_DAYS,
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
                 Show a session's evidence (lifecycle, model runs, tool calls,
                 replies, classified failures). --stream also replays Eve's own
                 stored session event stream.
  prune          Apply the configured local diagnostic retention now.
  verify [--restart] [--provider-failure] [--retention] [--evidence DIR]
                 Real acceptance: rejected credentials, authenticated Eve turn
                 through the proxy, diagnostic evidence, hardening and secret checks.`;

const ROOT = resolve(import.meta.dirname, "../..");
const ENV_FILE = resolve(ROOT, ".env");
const ctx: DockerContext = { root: ROOT };

function settings(): ComposeSettings {
  const values = readComposeSettings(ENV_FILE);
  if (!values.FACTORY_STATE_DIR || !values.PROXY_AUTH_VOLUME) {
    throw new Error("No factory settings found; run `pnpm factory bootstrap` first.");
  }
  // Settings written before retention was configurable get the 30-day default.
  return { DIAGNOSTIC_RETENTION_DAYS: DEFAULT_RETENTION_DAYS, ...values } as ComposeSettings;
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
      await composeInteractive(ctx, ["up", "-d", "--build", "--wait"]);
      await new EveClient(`http://127.0.0.1:${current.REVIEWER_PORT}`, undefined).waitReady();
      console.log(
        `Reviewer ready at http://127.0.0.1:${current.REVIEWER_PORT} (model local-proxy/${current.REVIEWER_MODEL}).`,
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
      console.log(
        `Reviewer health: ${health ?? "unreachable"}; model local-proxy/${current.REVIEWER_MODEL}`,
      );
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
      const { session, events } = showSession(ctx, argument);
      if (values.json) {
        console.log(JSON.stringify({ session, events }, null, 2));
      } else {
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
      return 0;
    }
    case "prune": {
      settings();
      const report = applyRetention(ctx);
      console.log(
        `Local diagnostic retention ${report.retentionDays} days: removed ${report.removed.length} expired session(s), kept ${report.kept}.`,
      );
      for (const sessionId of report.removed) console.log(`removed ${sessionId}`);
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
