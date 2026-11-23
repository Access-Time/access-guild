import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const APP = resolve(import.meta.dirname, "..");

/** Route of the webhook function in the deployment, also its directory under `functions/`. */
export const WEBHOOK_ROUTE = "api/github/webhook";
/** Route of the reconciliation function, invoked by the cron below and by the operator. */
export const RECONCILE_ROUTE = "api/github/reconcile";
/**
 * Every five minutes, in UTC. Vercel registers `crons` from the Build Output API config for the
 * production deployment only; Hobby refuses any schedule more frequent than daily at deploy time,
 * so this needs a Pro or Enterprise team.
 */
export const RECONCILE_SCHEDULE = "*/5 * * * *";

const FUNCTIONS = [
  // Webhook admission answers within GitHub's 10 s deadline; 15 s leaves room past its budget.
  { route: WEBHOOK_ROUTE, entry: "src/vercel-webhook.ts", maxDuration: 15 },
  // A reconciliation run stops starting work after its 40 s budget and finishes within 60 s.
  { route: RECONCILE_ROUTE, entry: "src/vercel-reconcile.ts", maxDuration: 60 },
];

/**
 * Writes the bridge as a Vercel Build Output API v3 tree: one Node.js function per route,
 * bundled so the deployment does not depend on how Vercel compiles workspace TypeScript, and
 * the reconciliation cron. Request helpers stay off so the webhook receives the raw body bytes
 * GitHub signed.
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
      { version: 3, crons: [{ path: `/${RECONCILE_ROUTE}`, schedule: RECONCILE_SCHEDULE }] },
      null,
      2,
    )}\n`,
  );
  return outputDir;
}

if (import.meta.main) {
  console.log(`Built ${await buildOutput()}`);
}
