import { readFileSync } from "node:fs";
import {
  type AgentSession,
  agentSession,
  readAgentKey,
} from "@access-guild/agent-runtime/agent-session";
import { renewingGatewayBoard } from "@access-guild/board-worker/gateway-board";
import type { Board } from "@vercel/board";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";

/** Where the Board gateway serves Board's HTTP API on the bridge. */
const GATEWAY_PATH = "/api/board-gateway";

/** Where the reviewer finds its review work on Board, and whose work it accepts. */
export interface BoardSettings {
  /** The review channel: the trust re-check refuses tasks anywhere else. */
  channel: string;
  /** The bridge producer actor (`<bridge principal>+bridge`): the only producer trusted. */
  trustedProducer: string;
  /** The bridge's Board gateway (`<bridge origin>/api/board-gateway`), the reviewer's only way to Board. */
  gatewayUrl: string;
  /** The mounted agent key of this paired machine; empty or absent until it is paired. */
  agentKeyFile: string;
  /** A review task's execution budget across its attempts (`REVIEW_DEADLINE_MINUTES`). */
  deadlineMs: number;
}

const DEFAULT_DEADLINE_MINUTES = 20;

/** An actor ID: a principal (`<where>:<who>`) with a profile (`+<profile>`). */
const ACTOR = /^[a-z]+:[^\s+]+\+([A-Za-z][A-Za-z0-9-]{0,31})$/;
/** A principal ID alone, without a profile. */
const PRINCIPAL = /^[a-z]+:[^\s+]+$/;
/** The profile the gateway gives the reviewer's own writes. */
const REVIEWER_PROFILE = "reviewer";

/**
 * The reviewer's Board settings from its environment, or null when no review channel is set
 * (the worker stays off; the Eve API still serves operators). A partial configuration is a
 * configuration error rather than a worker that silently does nothing.
 */
export function boardSettings(env: NodeJS.ProcessEnv = process.env): BoardSettings | null {
  const value = (key: string) => env[key]?.trim() || undefined;
  const channel = value("BOARD_REVIEW_CHANNEL");
  if (!channel) return null;
  const trustedProducer = value("BOARD_TRUSTED_PRODUCER");
  const bridgeUrl = value("BRIDGE_URL");
  const missing = [
    ...(trustedProducer ? [] : ["BOARD_TRUSTED_PRODUCER (run `pnpm factory board-setup`)"]),
    ...(bridgeUrl ? [] : ["BRIDGE_URL (run `pnpm factory setup`)"]),
  ];
  if (!trustedProducer || !bridgeUrl) {
    throw new Error(`Board review channel is set but ${missing.join(" and ")} missing.`);
  }
  const profile = ACTOR.exec(trustedProducer)?.[1];
  if (!profile) {
    throw new Error(
      PRINCIPAL.test(trustedProducer)
        ? `BOARD_TRUSTED_PRODUCER names a principal (${trustedProducer}); name the bridge producer actor ${trustedProducer}+bridge instead: the reviewer's own writes share that principal.`
        : `BOARD_TRUSTED_PRODUCER must be the bridge producer actor, such as vercel:project:<id>:production+bridge (got "${trustedProducer}").`,
    );
  }
  if (profile === REVIEWER_PROFILE) {
    throw new Error(
      `BOARD_TRUSTED_PRODUCER names the reviewer's own actor (${trustedProducer}); name the bridge producer actor (<principal>+bridge).`,
    );
  }
  let gatewayUrl: string;
  try {
    gatewayUrl = `${new URL(bridgeUrl).origin}${GATEWAY_PATH}`;
  } catch {
    throw new Error("BRIDGE_URL is not a URL; run `pnpm factory setup`.");
  }
  const deadline = value("REVIEW_DEADLINE_MINUTES") ?? String(DEFAULT_DEADLINE_MINUTES);
  if (!/^\d+$/.test(deadline) || Number(deadline) < 1) {
    throw new Error(
      `REVIEW_DEADLINE_MINUTES must be a whole number of minutes, at least 1 (got "${deadline}").`,
    );
  }
  return {
    channel,
    trustedProducer,
    gatewayUrl,
    agentKeyFile: value("AGENT_KEY_FILE") ?? DEFAULT_SECRET_FILES.agentKey,
    deadlineMs: Number(deadline) * 60_000,
  };
}

/**
 * How the reviewer proves itself to the bridge: session tokens for this machine's paired agent
 * key. The bridge gets a signature, never the key.
 */
export interface ReviewerCredential {
  /** The session token the bridge accepts now, renewed before it expires. */
  bearer(): Promise<string>;
  /** The paired session behind it. */
  session: AgentSession;
}

/**
 * The reviewer's credential for the bridge: this machine's paired agent key. Fails closed at
 * once, naming the key and the fix, when its file is absent, empty or malformed; never echoes a
 * value. The key file is read at use time.
 */
export function reviewerCredential(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile">,
): ReviewerCredential {
  if (!hasContent(settings.agentKeyFile)) {
    throw new Error(
      "This machine is not paired with the bridge: the reviewer agent key is empty. Pair it with `pnpm factory setup` (docs/setup.md), then `pnpm factory up`.",
    );
  }
  readAgentKey(settings.agentKeyFile, "Reviewer agent key");
  const session = agentSession({
    bridgeUrl: new URL(settings.gatewayUrl).origin,
    keyFile: settings.agentKeyFile,
    role: "reviewer",
  });
  return { bearer: () => session.token(), session };
}

/** The reviewer's Board handle through the gateway, and its credential. */
export interface ReviewerBoardAccess {
  board: Board;
  credential: ReviewerCredential;
  /** Resolves once the handle has a bearer in place; rejects with why it has none. */
  ready(): Promise<void>;
  stop(): void;
}

/**
 * The reviewer's handle on Board: the bridge's Board gateway, with a session token for this
 * machine's paired agent key that is renewed before it expires (`onRenewalError` hears each
 * failed renewal). The reviewer holds no Board credential; the gateway sets the profile
 * (`reviewer`) and the review-channel narrowing itself. Side effects as `renewingGatewayBoard`:
 * the token reaches `@vercel/board` through this process's `BOARD_TOKEN` only (a named exception
 * in CODING_STANDARDS.md › Credentials); git children never inherit `BOARD_*` (see `git.ts`).
 */
export function reviewerBoardAccess(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile">,
  onRenewalError?: (error: unknown) => void,
): ReviewerBoardAccess {
  const credential = reviewerCredential(settings);
  const renewing = renewingGatewayBoard({
    url: settings.gatewayUrl,
    token: credential.bearer,
    ...(onRenewalError ? { onError: onRenewalError } : {}),
  });
  return { ...renewing, credential };
}

/** Whether a credential file is there and holds something; absent or empty both mean no. */
function hasContent(file: string): boolean {
  try {
    return readFileSync(file, "utf8").trim() !== "";
  } catch {
    return false;
  }
}
