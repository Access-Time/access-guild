import { type Board, board } from "@vercel/board";
import { DEFAULT_SECRET_FILES, readCredential } from "./credentials.ts";

const DEFAULT_PROFILE = "reviewer";

/** Where the reviewer finds its review work on Board, and whose work it accepts. */
export interface BoardSettings {
  /** The Vercel team whose board holds the review channel (slug or `team_…` id). */
  team: string;
  /** A named team board; the team's default board when absent. */
  name?: string;
  channel: string;
  /** Principal or actor ID of the only producer whose review tasks are worked. */
  trustedProducer: string;
  /** The profile the reviewer writes as: attribution, not a separate credential. */
  profile: string;
  tokenFile: string;
  /** A review task's active-job budget across its attempts (`REVIEW_JOB_DEADLINE_MINUTES`). */
  jobDeadlineMs: number;
}

const DEFAULT_JOB_DEADLINE_MINUTES = 20;

/** A principal or actor ID (`<where>:<who>`, optionally `+<profile>`), never a bare handle. */
const PRINCIPAL_OR_ACTOR = /^[a-z]+:[^\s+]+(\+[A-Za-z][A-Za-z0-9-]{0,31})?$/;

/**
 * The reviewer's Board settings from its environment, or null when no review channel is set
 * (the worker stays off; the Eve API still serves operators). A partial configuration is a
 * configuration error rather than a worker that silently does nothing.
 */
export function boardSettings(env: NodeJS.ProcessEnv = process.env): BoardSettings | null {
  const value = (key: string) => env[key]?.trim() || undefined;
  const channel = value("BOARD_REVIEW_CHANNEL");
  if (!channel) return null;
  const team = value("BOARD_TEAM");
  const trustedProducer = value("BOARD_TRUSTED_PRODUCER");
  const missing = [
    ...(team ? [] : ["BOARD_TEAM"]),
    ...(trustedProducer ? [] : ["BOARD_TRUSTED_PRODUCER"]),
  ];
  if (!team || !trustedProducer) {
    throw new Error(
      `Board review channel is set but ${missing.join(" and ")} missing; run \`pnpm factory board-setup\`.`,
    );
  }
  if (!PRINCIPAL_OR_ACTOR.test(trustedProducer)) {
    throw new Error(
      `BOARD_TRUSTED_PRODUCER must be a principal or actor ID such as vercel:project:<id>:production, not a handle (got "${trustedProducer}").`,
    );
  }
  const deadline = value("REVIEW_JOB_DEADLINE_MINUTES") ?? String(DEFAULT_JOB_DEADLINE_MINUTES);
  if (!/^\d+$/.test(deadline) || Number(deadline) < 1) {
    throw new Error(
      `REVIEW_JOB_DEADLINE_MINUTES must be a whole number of minutes, at least 1 (got "${deadline}").`,
    );
  }
  const name = value("BOARD_NAME");
  return {
    team,
    ...(name ? { name } : {}),
    channel,
    trustedProducer,
    profile: value("BOARD_PROFILE") ?? DEFAULT_PROFILE,
    tokenFile: value("BOARD_TOKEN_FILE") ?? DEFAULT_SECRET_FILES.boardToken,
    jobDeadlineMs: Number(deadline) * 60_000,
  };
}

/**
 * A fetch that sends the mounted Board credential as a Bearer token, read at each request so a
 * rotated credential applies and none is kept in memory or configuration. Missing or empty
 * credentials fail closed with an error naming the credential, never its value.
 */
export function boardCredentialFetch(tokenFile: string): typeof fetch {
  return async (input, init = {}) => {
    const token = readCredential(tokenFile, "Board credential");
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : {}));
    headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
}

/** The reviewer's handle on the team's hosted board, acting as its profile. */
export function reviewerBoard(settings: BoardSettings): Board {
  return board({
    team: settings.team,
    ...(settings.name ? { name: settings.name, ensure: false } : {}),
    fetch: boardCredentialFetch(settings.tokenFile),
  }).as(settings.profile);
}
