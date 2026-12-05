import { readFileSync } from "node:fs";
import {
  type AgentSession,
  agentSession,
  readAgentKey,
} from "@access-guild/agent-runtime/agent-session";
import { agentSecretFiles } from "@access-guild/agent-runtime/credentials";
import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-pairing";
import type { Board } from "@vercel/board";
import { renewingGatewayBoard } from "./board-gateway.ts";

const GATEWAY_PATH = "/api/board-gateway";

export interface BoardSettings {
  channel: string;
  trustedProducer: string;
  gatewayUrl: string;
  agentKeyFile: string;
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

const ACTOR = /^[a-z]+:[^\s+]+\+([A-Za-z][A-Za-z0-9-]{0,31})$/;
const PRINCIPAL = /^[a-z]+:[^\s+]+$/;

const capitalized = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

export function boardSettings(
  env: NodeJS.ProcessEnv,
  { role, deadline }: AgentBoardOptions,
): BoardSettings | null {
  const value = (key: string) => env[key]?.trim() || undefined;
  const channel = value("BOARD_CHANNEL");
  if (!channel) return null;
  const trustedProducer = value("BOARD_TRUSTED_PRODUCER");
  const bridgeUrl = value("BRIDGE_URL");
  const missing = [
    ...(trustedProducer ? [] : ["BOARD_TRUSTED_PRODUCER (run `pnpm factory board-setup`)"]),
    ...(bridgeUrl ? [] : ["BRIDGE_URL (run `pnpm factory setup`)"]),
  ];
  if (!trustedProducer || !bridgeUrl) {
    throw new Error(`Board channel is set but ${missing.join(" and ")} missing.`);
  }
  const profile = ACTOR.exec(trustedProducer)?.[1];
  if (!profile) {
    throw new Error(
      PRINCIPAL.test(trustedProducer)
        ? `BOARD_TRUSTED_PRODUCER names a principal (${trustedProducer}); name the bridge producer actor ${trustedProducer}+bridge instead: the ${role}'s own writes share that principal.`
        : `BOARD_TRUSTED_PRODUCER must be the bridge producer actor, such as vercel:project:<id>:production+bridge (got "${trustedProducer}").`,
    );
  }
  if ((AGENT_ROLES as readonly string[]).includes(profile)) {
    throw new Error(
      `BOARD_TRUSTED_PRODUCER names the ${profile === role ? `${role}'s own` : `${profile}'s`} actor (${trustedProducer}); name the bridge producer actor (<principal>+bridge).`,
    );
  }
  let gatewayUrl: string;
  try {
    gatewayUrl = `${new URL(bridgeUrl).origin}${GATEWAY_PATH}`;
  } catch {
    throw new Error("BRIDGE_URL is not a URL; run `pnpm factory setup`.");
  }
  const minutes = value(deadline.setting) ?? String(deadline.defaultMinutes);
  if (!/^\d+$/.test(minutes) || Number(minutes) < 1) {
    throw new Error(
      `${deadline.setting} must be a whole number of minutes, at least 1 (got "${minutes}").`,
    );
  }
  return {
    channel,
    trustedProducer,
    gatewayUrl,
    agentKeyFile: value("AGENT_KEY_FILE") ?? agentSecretFiles(role).agentKey,
    deadlineMs: Number(minutes) * 60_000,
  };
}

export interface AgentCredential {
  bearer(): Promise<string>;
  session: AgentSession;
}

export function agentCredential(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile">,
  role: AgentRole,
): AgentCredential {
  if (!hasContent(settings.agentKeyFile)) {
    throw new Error(
      `This machine is not paired with the bridge: the ${role} agent key is empty. Pair it with \`pnpm factory setup\` (docs/setup.md).`,
    );
  }
  readAgentKey(settings.agentKeyFile, `${capitalized(role)} agent key`);
  const session = agentSession({
    bridgeUrl: new URL(settings.gatewayUrl).origin,
    keyFile: settings.agentKeyFile,
    role,
  });
  return { bearer: () => session.token(), session };
}

export interface AgentBoardAccess {
  board: Board;
  credential: AgentCredential;
  ready(): Promise<void>;
  stop(): void;
}

export function agentBoardAccess(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile">,
  role: AgentRole,
  onRenewalError?: (error: unknown) => void,
): AgentBoardAccess {
  const credential = agentCredential(settings, role);
  const renewing = renewingGatewayBoard({
    url: settings.gatewayUrl,
    token: credential.bearer,
    ...(onRenewalError ? { onError: onRenewalError } : {}),
  });
  return { ...renewing, credential };
}

function hasContent(file: string): boolean {
  try {
    return readFileSync(file, "utf8").trim() !== "";
  } catch {
    return false;
  }
}
