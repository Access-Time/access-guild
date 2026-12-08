import { readFileSync } from "node:fs";
import { agentSecretFiles } from "@access-guild/agent-runtime/credentials";
import { type AgentRole, MACHINE_KEY_FORMAT } from "@access-guild/contracts/agent-roles";
import { DEADLINE_BOUNDS } from "./board-worker.ts";

export interface BoardSettings {
  hubUrl: string;
  machineKeyFile: string;
  deadlineMs: number;
}

export interface DeadlineSetting {
  setting: string;
  defaultMinutes: number;
}

export interface AgentBoardOptions {
  role: AgentRole;
  deadline: DeadlineSetting;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "host.docker.internal"]);
const MINUTE = 60_000;

export function boardSettings(
  env: NodeJS.ProcessEnv,
  { role, deadline }: AgentBoardOptions,
): BoardSettings | null {
  const value = (key: string) => env[key]?.trim() || undefined;
  const hubUrl = value("HUB_URL");
  if (!hubUrl) return null;
  checkHubUrl(hubUrl);
  const minutes = value(deadline.setting) ?? String(deadline.defaultMinutes);
  const deadlineMs = Number(minutes) * MINUTE;
  if (
    !/^\d+$/.test(minutes) ||
    deadlineMs < DEADLINE_BOUNDS.min ||
    deadlineMs > DEADLINE_BOUNDS.max
  ) {
    throw new Error(
      `${deadline.setting} must be a whole number of minutes from ${DEADLINE_BOUNDS.min / MINUTE} to ${DEADLINE_BOUNDS.max / MINUTE} (got "${minutes}").`,
    );
  }
  return {
    hubUrl,
    machineKeyFile: value("MACHINE_KEY_FILE") ?? agentSecretFiles(role).machineKey,
    deadlineMs,
  };
}

function checkHubUrl(hubUrl: string): void {
  let url: URL;
  try {
    url = new URL(hubUrl);
  } catch {
    throw new Error("HUB_URL is not a URL; run `pnpm factory setup`.");
  }
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return;
  throw new Error(
    "HUB_URL must be https, except for loopback or host.docker.internal; run `pnpm factory setup`.",
  );
}

export function readMachineKey(file: string, role: AgentRole): string {
  const fix = `run \`pnpm factory machine-key ${role}\``;
  let key: string;
  try {
    key = readFileSync(file, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`The ${role} machine key file ${file} is unreadable (${code}); ${fix}.`);
  }
  if (key === "") throw new Error(`The ${role} machine key file ${file} is empty; ${fix}.`);
  if (!MACHINE_KEY_FORMAT.test(key)) {
    throw new Error(
      `The ${role} machine key file ${file} does not hold a machine key (agm_…); ${fix}.`,
    );
  }
  return key;
}
