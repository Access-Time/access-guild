import { createHash, timingSafeEqual } from "node:crypto";
import type { AgentRole } from "@access-guild/contracts/agent-pairing";
import { looksLikeSessionToken, MIN_SECRET_LENGTH, readSessionToken } from "./agent-credentials.ts";

/** The settings an agent route checks callers with, read per request. */
export interface AgentAccessConfig {
  /** `AGENT_ADMIN_SECRET`: session tokens are signed with a key derived from it. */
  agentAdminSecret?: string | undefined;
  /** `REVIEWER_ACCESS_KEY`: the legacy shared key, accepted as a reviewer while it is set. */
  reviewerAccessKey?: string | undefined;
}

/** Who called: a paired machine with a session token, or a holder of the legacy key. */
export interface AgentCaller {
  /** The paired machine's name; `legacy` for the legacy key, which names no machine. */
  name: string;
  role: AgentRole;
  /** The paired key's fingerprint; absent for the legacy key. */
  fingerprint?: string;
}

export interface AgentRefusal {
  status: 401 | 500;
  outcome: "rejected" | "failed";
  /** `session_expired` asks the agent for a new session token; it is no configuration problem. */
  code: "unauthorized" | "session_expired" | "gateway_misconfigured";
  reason: string;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Authenticates an agent's request to the Board gateway or repository access: a session token
 * the bridge issued to a paired machine (checked with the key derived from `AGENT_ADMIN_SECRET`,
 * no Board read), or, while `REVIEWER_ACCESS_KEY` is set, the legacy shared key as a reviewer
 * (constant-time comparison). A bridge with neither usable refuses every caller as a
 * misconfiguration naming the settings; no credential is ever echoed.
 */
export function authenticateAgent(
  config: AgentAccessConfig,
  authorization: string | null,
  now = Date.now(),
): { caller: AgentCaller } | { refusal: AgentRefusal } {
  const adminSecret = usable(config.agentAdminSecret);
  const legacyKey = usable(config.reviewerAccessKey);
  const shortLegacyKey = !!config.reviewerAccessKey && !legacyKey;
  if ((!adminSecret && !legacyKey) || shortLegacyKey || (config.agentAdminSecret && !adminSecret)) {
    return {
      refusal: {
        status: 500,
        outcome: "failed",
        code: "gateway_misconfigured",
        reason: `bridge misconfigured: AGENT_ADMIN_SECRET (or the legacy REVIEWER_ACCESS_KEY) is unset or shorter than ${MIN_SECRET_LENGTH} characters`,
      },
    };
  }
  const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
  const unauthorized = {
    refusal: {
      status: 401,
      outcome: "rejected",
      code: "unauthorized",
      reason: "missing or wrong agent credential (session token or reviewer access key)",
    },
  } as const;
  if (!bearer) return unauthorized;
  if (adminSecret && looksLikeSessionToken(bearer)) {
    const claims = readSessionToken(adminSecret, bearer, now);
    if (claims === "expired") {
      return {
        refusal: {
          status: 401,
          outcome: "rejected",
          code: "session_expired",
          reason: "the session token expired; ask the bridge for a new one",
        },
      };
    }
    if (!claims) return unauthorized;
    return {
      caller: { name: claims.name, role: claims.role, fingerprint: claims.fingerprint },
    };
  }
  if (legacyKey && timingSafeEqual(digest(bearer), digest(legacyKey))) {
    return { caller: { name: "legacy", role: "reviewer" } };
  }
  return unauthorized;
}

function usable(secret: string | undefined): string | undefined {
  return secret && secret.length >= MIN_SECRET_LENGTH ? secret : undefined;
}
