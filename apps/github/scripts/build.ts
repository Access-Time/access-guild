import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const APP = resolve(import.meta.dirname, "..");

/** Route of the webhook function in the deployment, also its directory under `functions/`. */
export const WEBHOOK_ROUTE = "api/github/webhook";

/**
 * Writes the bridge as a Vercel Build Output API v3 tree: one Node.js function, bundled so the
 * deployment does not depend on how Vercel compiles workspace TypeScript. Request helpers stay
 * off so the function receives the raw body bytes GitHub signed.
 */
export async function buildOutput(outputDir = join(APP, ".vercel/output")): Promise<string> {
  rmSync(outputDir, { recursive: true, force: true });
  const functionDir = join(outputDir, "functions", `${WEBHOOK_ROUTE}.func`);
  mkdirSync(functionDir, { recursive: true });
  await build({
    entryPoints: [join(APP, "src/vercel-function.ts")],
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
        maxDuration: 15,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(outputDir, "config.json"), `${JSON.stringify({ version: 3 }, null, 2)}\n`);
  return outputDir;
}

if (import.meta.main) {
  console.log(`Built ${await buildOutput()}`);
}
