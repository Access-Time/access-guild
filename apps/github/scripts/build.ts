import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { AGENTS_PATH_PARAM } from "../src/agents.ts";
import { BOARD_GATEWAY_PREFIX, BOARD_PATH_PARAM } from "../src/board-gateway.ts";
import {
  PUBLICATION_RECOVERY_CRON,
  PUBLICATION_RECOVERY_ROUTE,
} from "../src/publication-recovery-schedule.ts";
import { RECONCILE_CRON, RECONCILE_ROUTE } from "../src/reconcile-schedule.ts";

const APP = resolve(import.meta.dirname, "..");

/** Route of the webhook function in the deployment, also its directory under `functions/`. */
export const WEBHOOK_ROUTE = "api/github/webhook";
/** Route the reviewer asks for read-only repository access for a review task it holds. */
export const REPOSITORY_ACCESS_ROUTE = "api/github/repository-access";
/** The Board gateway's function; every Board path under it is rewritten to it. */
export const BOARD_GATEWAY_ROUTE = BOARD_GATEWAY_PREFIX.slice(1);
/** Agent pairing: pairing codes, pairing, session tokens, rotation, the registry and revocation. */
export const AGENTS_ROUTE = "api/agents";
/** The deployment's Board route: Vercel's Board API wakes the publication watcher below it. */
export const BOARD_ROUTE = "api/board";

const FUNCTIONS = [
  // Webhook admission answers within GitHub's 10 s deadline; 15 s leaves room past its budget.
  { route: WEBHOOK_ROUTE, entry: "src/vercel-webhook.ts", maxDuration: 15 },
  // A reconciliation run stops starting work after its 40 s budget and finishes within 60 s.
  { route: RECONCILE_ROUTE, entry: "src/vercel-reconcile.ts", maxDuration: 60 },
  // One Board read and two GitHub calls within an 8 s budget.
  { route: REPOSITORY_ACCESS_ROUTE, entry: "src/vercel-repository-access.ts", maxDuration: 15 },
  // One Board call; claim-and-wait is capped at 25 s, so 30 s leaves room past it.
  { route: BOARD_GATEWAY_ROUTE, entry: "src/vercel-board-gateway.ts", maxDuration: 30 },
  // At most two registry reads and three registry writes on Board.
  { route: AGENTS_ROUTE, entry: "src/vercel-agents.ts", maxDuration: 15 },
  // A wake-up runs the publication watcher: Board and GitHub reads, one review, Board records.
  { route: BOARD_ROUTE, entry: "src/vercel-board-route.ts", maxDuration: 60 },
  // Publication recovery stops starting deliveries after its 240 s budget; each takes 40 s at most.
  {
    route: PUBLICATION_RECOVERY_ROUTE,
    entry: "src/vercel-publication-recovery.ts",
    maxDuration: 300,
  },
];

/**
 * Writes the bridge as a Vercel Build Output API v3 tree: one Node.js function per route,
 * bundled so the deployment does not depend on how Vercel compiles workspace TypeScript, and
 * the reconciliation and publication recovery crons. Request helpers stay off so the webhook
 * receives the raw body bytes GitHub signed and the Board gateway forwards bodies as sent. Three
 * routes send paths below a function to it: Board gateway paths, carrying the path in
 * `board-path`, agent pairing paths, carrying it in `agents-path`, and Board's wake-up and
 * registration paths to the Board function.
 */
export async function buildOutput(outputDir = join(APP, ".vercel/output")): Promise<string> {
  rmSync(outputDir, { recursive: true, force: true });
  for (const fn of FUNCTIONS) {
    const functionDir = join(outputDir, "functions", `${fn.route}.func`);
    mkdirSync(functionDir, { recursive: true });
    await build({
      entryPoints: [join(APP, fn.entry)],
      outfile: join(functionDir, "index.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      // Board's optional sync adapters are peer dependencies the bridge never loads.
      external: ["chat", "@chat-adapter/*", "@vercel/connect"],
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
      logLevel: "warning",
    });
    writeFileSync(
      join(functionDir, ".vc-config.json"),
      `${JSON.stringify(
        {
          runtime: "nodejs24.x",
          handler: "index.mjs",
          launcherType: "Nodejs",
          shouldAddHelpers: false,
          maxDuration: fn.maxDuration,
        },
        null,
        2,
      )}\n`,
    );
  }
  writeFileSync(
    join(outputDir, "config.json"),
    `${JSON.stringify(
      {
        version: 3,
        routes: [
          { handle: "filesystem" },
          {
            src: `^/${BOARD_GATEWAY_ROUTE}/(.*)$`,
            dest: `/${BOARD_GATEWAY_ROUTE}?${BOARD_PATH_PARAM}=$1`,
          },
          { src: `^/${AGENTS_ROUTE}/(.*)$`, dest: `/${AGENTS_ROUTE}?${AGENTS_PATH_PARAM}=$1` },
          // Board wakes and registers the watcher at `/api/board/wake` and `/api/board/watchers`:
          // paths below the Board function, which serves them under its `basePath`.
          { src: `^/${BOARD_ROUTE}/(.*)$`, dest: `/${BOARD_ROUTE}` },
        ],
        crons: [RECONCILE_CRON, PUBLICATION_RECOVERY_CRON].map(({ path, schedule }) => ({
          path,
          schedule,
        })),
      },
      null,
      2,
    )}\n`,
  );
  return outputDir;
}

if (import.meta.main) {
  console.log(`Built ${await buildOutput()}`);
}
