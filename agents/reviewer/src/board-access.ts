import { readCredential } from "@access-guild/agent-runtime/credentials";
import { type Board, board } from "@vercel/board";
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
  /** The mounted reviewer access key, which the gateway accepts as the reviewer. */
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
    keyFile: value("BRIDGE_KEY_FILE") ?? DEFAULT_SECRET_FILES.bridgeKey,
    deadlineMs: Number(deadline) * 60_000,
  };
}

/**
 * The reviewer's handle on Board: the bridge's Board gateway, authenticated with the reviewer
 * access key. Side effect: sets this process's `BOARD_URL` and `BOARD_TOKEN` and clears
 * `BOARD_PROFILE` (a named exception in CODING_STANDARDS.md › Credentials). The reviewer holds no Board credential; the gateway sets the profile (`reviewer`)
 * and the review-channel narrowing itself. A missing or empty key fails closed, naming the key.
 *
 * `@vercel/board` reaches a board at a URL only through `BOARD_URL` and `BOARD_TOKEN` (its HTTP
 * backend takes no URL or credential of ours), so the key is handed to it there, in this process
 * only: git children never inherit `BOARD_*` (see `git.ts`). A rotated key applies at restart.
 */
export function reviewerBoard(settings: Pick<BoardSettings, "gatewayUrl" | "keyFile">): Board {
  const key = readCredential(settings.keyFile, "Reviewer access key");
  process.env.BOARD_URL = settings.gatewayUrl;
  process.env.BOARD_TOKEN = key;
  delete process.env.BOARD_PROFILE;
  return board();
}
