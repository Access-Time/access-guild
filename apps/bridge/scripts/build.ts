import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { AGENTS_PATH_PARAM } from "../src/agents.ts";
import { BOARD_GATEWAY_PREFIX, BOARD_PATH_PARAM } from "../src/board-gateway.ts";

const APP = resolve(import.meta.dirname, "..");

export const WEBHOOK_ROUTE = "api/github/webhook";
export const REPOSITORY_ACCESS_ROUTE = "api/github/repository-access";
export const BOARD_GATEWAY_ROUTE = BOARD_GATEWAY_PREFIX.slice(1);
export const AGENTS_ROUTE = "api/agents";
export const BOARD_ROUTE = "api/board";

const FUNCTIONS = [
  { route: WEBHOOK_ROUTE, entry: "src/vercel-webhook.ts", maxDuration: 15 },
  { route: REPOSITORY_ACCESS_ROUTE, entry: "src/vercel-repository-access.ts", maxDuration: 15 },
  { route: BOARD_GATEWAY_ROUTE, entry: "src/vercel-board-gateway.ts", maxDuration: 30 },
  { route: AGENTS_ROUTE, entry: "src/vercel-agents.ts", maxDuration: 15 },
  { route: BOARD_ROUTE, entry: "src/vercel-board-route.ts", maxDuration: 60 },
];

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
          { src: `^/${BOARD_ROUTE}/(.*)$`, dest: `/${BOARD_ROUTE}` },
        ],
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
