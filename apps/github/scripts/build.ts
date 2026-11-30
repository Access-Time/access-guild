import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { BOARD_PATH_PARAM } from "../src/board-gateway.ts";
import { RECONCILE_CRON, RECONCILE_ROUTE } from "../src/reconcile-schedule.ts";

const APP = resolve(import.meta.dirname, "..");

/** Route of the webhook function in the deployment, also its directory under `functions/`. */
export const WEBHOOK_ROUTE = "api/github/webhook";
/** Route the reviewer asks for read-only repository access for a review task it holds. */
export const REPOSITORY_ACCESS_ROUTE = "api/github/repository-access";
/** The Board gateway's function; every Board path under it is rewritten to it. */
export const BOARD_GATEWAY_ROUTE = "api/board";

const FUNCTIONS = [
  // Webhook admission answers within GitHub's 10 s deadline; 15 s leaves room past its budget.
  { route: WEBHOOK_ROUTE, entry: "src/vercel-webhook.ts", maxDuration: 15 },
  // A reconciliation run stops starting work after its 40 s budget and finishes within 60 s.
  { route: RECONCILE_ROUTE, entry: "src/vercel-reconcile.ts", maxDuration: 60 },
  // One Board read and two GitHub calls within an 8 s budget.
  { route: REPOSITORY_ACCESS_ROUTE, entry: "src/vercel-repository-access.ts", maxDuration: 15 },
  // One Board call; claim-and-wait is capped at 25 s, so 30 s leaves room past it.
  { route: BOARD_GATEWAY_ROUTE, entry: "src/vercel-board-gateway.ts", maxDuration: 30 },
];

/**
 * Writes the bridge as a Vercel Build Output API v3 tree: one Node.js function per route,
 * bundled so the deployment does not depend on how Vercel compiles workspace TypeScript, and
 * the reconciliation cron. Request helpers stay off so the webhook receives the raw body bytes
 * GitHub signed and the Board gateway forwards bodies as sent. Board paths under the gateway's
 * prefix are rewritten to its function, carrying the path in `board-path`.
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
        ],
        crons: [{ path: RECONCILE_CRON.path, schedule: RECONCILE_CRON.schedule }],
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
