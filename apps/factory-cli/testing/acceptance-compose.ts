import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentStatus,
  agentStatus,
  CONTAINER_STATE_FILE,
} from "@access-guild/contracts/agent-control";
import { AGENTS } from "../src/machine/agents.ts";
import { readComposeSettings } from "../src/machine/state.ts";
import { runChecked, runChild } from "./child-process.ts";

export interface AcceptanceCompose {
  project: string;
  up(): Promise<void>;
  down(): Promise<void>;
  lifecycle(service: string): Promise<AgentStatus | undefined>;
  logs(): Promise<string>;
}

export function acceptanceCompose(options: {
  root: string;
  dir: string;
  project: string;
  envFile: string;
  caFile: string;
}): AcceptanceCompose {
  const override = join(options.dir, "compose.acceptance.json");
  const services = Object.fromEntries(
    AGENTS.map((agent) => [
      agent.service,
      {
        image: `${options.project}/${agent.service}:local`,
        volumes: [`${options.caFile}:/etc/ssl/certs/ca-certificates.crt:ro`],
      },
    ]),
  );
  writeFileSync(override, JSON.stringify({ services }, null, 2));
  const log = join(options.dir, "compose.log");
  const settings = readComposeSettings(options.envFile);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !(name in settings) && !name.startsWith("COMPOSE_"),
    ),
  );
  const base = [
    "compose",
    "-p",
    options.project,
    "--project-directory",
    options.root,
    "-f",
    join(options.root, "compose.yaml"),
    "-f",
    override,
    "--env-file",
    options.envFile,
  ];
  const compose = (args: readonly string[]) =>
    runChecked("docker", [...base, ...args], {
      cwd: options.root,
      env,
      onLine: (line) => appendFileSync(log, `${line}\n`),
    });

  return {
    project: options.project,
    async up() {
      await compose(["up", "-d", "--wait", "--build", "--remove-orphans"]);
    },
    async down() {
      await compose(["down", "--volumes", "--remove-orphans"]);
    },
    async lifecycle(service) {
      const read = await runChild(
        "docker",
        [...base, "exec", "-T", service, "cat", CONTAINER_STATE_FILE],
        { cwd: options.root, env },
      );
      if (read.status !== 0) return undefined;
      const parsed = agentStatus.safeParse(JSON.parse(read.stdout));
      return parsed.success ? parsed.data : undefined;
    },
    async logs() {
      const result = await runChild("docker", [...base, "logs", "--no-color", "--tail", "120"], {
        cwd: options.root,
        env,
      });
      return `${result.stdout}${result.stderr}`;
    },
  };
}
