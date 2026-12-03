import { readFileSync } from "node:fs";
import {
  type AgentSession,
  agentSession,
  readAgentKey,
} from "@access-guild/agent-runtime/agent-session";
import { readCredential } from "@access-guild/agent-runtime/credentials";
import { gatewayBoard, renewingGatewayBoard } from "@access-guild/board-worker/gateway-board";
import type { Board } from "@vercel/board";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";

/** Where the Board gateway serves Board's HTTP API on the bridge. */
const GATEWAY_PATH = "/api/board-gateway";

/** Where the reviewer finds its review work on Board, and whose work it accepts. */
export interface BoardSettings {
  /** The review channel: the trust re-check refuses tasks anywhere else. */
  channel: string;
  /** The bridge producer actor (`<bridge principal>+github-bridge`): the only producer trusted. */
  trustedProducer: string;
  /** The bridge's Board gateway (`<bridge origin>/api/board-gateway`), the reviewer's only way to Board. */
  gatewayUrl: string;
  /** The mounted agent key of this paired machine; empty or absent until it is paired. */
  agentKeyFile: string;
  /** The mounted legacy reviewer access key, used only while no agent key is paired. */
  keyFile: string;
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
  const bridgeUrl = value("GITHUB_BRIDGE_URL");
  const missing = [
    ...(trustedProducer ? [] : ["BOARD_TRUSTED_PRODUCER (run `pnpm factory board-setup`)"]),
    ...(bridgeUrl ? [] : ["GITHUB_BRIDGE_URL (run `pnpm factory bridge-access`)"]),
  ];
  if (!trustedProducer || !bridgeUrl) {
    throw new Error(`Board review channel is set but ${missing.join(" and ")} missing.`);
  }
  const profile = ACTOR.exec(trustedProducer)?.[1];
  if (!profile) {
    throw new Error(
      PRINCIPAL.test(trustedProducer)
        ? `BOARD_TRUSTED_PRODUCER names a principal (${trustedProducer}); name the bridge producer actor ${trustedProducer}+github-bridge instead: the reviewer's own writes share that principal.`
        : `BOARD_TRUSTED_PRODUCER must be the bridge producer actor, such as vercel:project:<id>:production+github-bridge (got "${trustedProducer}").`,
    );
  }
  if (profile === REVIEWER_PROFILE) {
    throw new Error(
      `BOARD_TRUSTED_PRODUCER names the reviewer's own actor (${trustedProducer}); name the bridge producer actor (<principal>+github-bridge).`,
    );
  }
  let gatewayUrl: string;
  try {
    gatewayUrl = `${new URL(bridgeUrl).origin}${GATEWAY_PATH}`;
  } catch {
    throw new Error("GITHUB_BRIDGE_URL is not a URL; run `pnpm factory bridge-access`.");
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
    keyFile: value("BRIDGE_KEY_FILE") ?? DEFAULT_SECRET_FILES.bridgeKey,
    deadlineMs: Number(deadline) * 60_000,
  };
}

/**
 * The reviewer's handle on Board with the legacy key: the bridge's Board gateway, authenticated
 * with the reviewer access key. Side effect: sets this process's `BOARD_URL` and `BOARD_TOKEN` and clears
 * `BOARD_PROFILE` (a named exception in CODING_STANDARDS.md › Credentials). The reviewer holds no Board credential; the gateway sets the profile (`reviewer`)
 * and the review-channel narrowing itself. A missing or empty key fails closed, naming the key.
 * `gatewayBoard` hands the key to `@vercel/board` in this process only: git children never
 * inherit `BOARD_*` (see `git.ts`). A rotated key applies at restart.
 */
export function reviewerBoard(settings: Pick<BoardSettings, "gatewayUrl" | "keyFile">): Board {
  const key = readCredential(settings.keyFile, "Reviewer access key");
  return gatewayBoard({ url: settings.gatewayUrl, key });
}

/** How the reviewer proves itself to the bridge: its paired agent key, or the legacy shared key. */
export interface ReviewerCredential {
  /** `paired`: session tokens for this machine's agent key; `legacy`: the reviewer access key. */
  mode: "paired" | "legacy";
  /** The bearer the bridge accepts now: a session token (renewed as needed) or the legacy key. */
  bearer(): Promise<string>;
  /** The paired session, renewed before its tokens expire; absent for the legacy key. */
  session?: AgentSession;
}

/**
 * The reviewer's credential for the bridge: a paired agent key when its file holds one (the bridge
 * then gets a signature, never the key), else the legacy reviewer access key. Fails closed at
 * once, naming both and the fix, when neither is there, or when the agent key is malformed; never
 * echoes a value. Each file is read at use time.
 */
export function reviewerCredential(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile" | "keyFile">,
): ReviewerCredential {
  if (hasContent(settings.agentKeyFile)) {
    readAgentKey(settings.agentKeyFile, "Reviewer agent key");
    const session = agentSession({
      bridgeUrl: new URL(settings.gatewayUrl).origin,
      keyFile: settings.agentKeyFile,
      role: "reviewer",
    });
    return { mode: "paired", bearer: () => session.token(), session };
  }
  if (hasContent(settings.keyFile)) {
    return {
      mode: "legacy",
      bearer: async () => readCredential(settings.keyFile, "Reviewer access key"),
    };
  }
  throw new Error(
    "This machine is not paired with the GitHub bridge: the reviewer agent key is empty and no legacy reviewer access key is set. Pair it with `pnpm factory setup` (docs/setup.md), then `pnpm factory up`.",
  );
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
 * The reviewer's handle on Board for either credential: with a paired agent key, a gateway handle
 * whose session token is renewed before it expires (`onRenewalError` hears each failed renewal);
 * with the legacy key, the same handle as `reviewerBoard`. Side effects as `gatewayBoard`.
 */
export function reviewerBoardAccess(
  settings: Pick<BoardSettings, "gatewayUrl" | "agentKeyFile" | "keyFile">,
  onRenewalError?: (error: unknown) => void,
): ReviewerBoardAccess {
  const credential = reviewerCredential(settings);
  if (credential.mode === "legacy") {
    const board = reviewerBoard(settings);
    return { board, credential, ready: async () => {}, stop: () => {} };
  }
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
