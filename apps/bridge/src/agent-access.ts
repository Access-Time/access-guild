import type { AgentRole } from "@access-guild/contracts/agent-pairing";
import { MIN_SECRET_LENGTH, readSessionToken } from "./agent-credentials.ts";

/** The settings an agent route checks callers with, read per request. */
export interface AgentAccessConfig {
  /** `AGENT_ADMIN_SECRET`: session tokens are signed with a key derived from it. */
  agentAdminSecret?: string | undefined;
}

/** Who called: a paired machine with a session token. */
export interface AgentCaller {
  /** The paired machine's name. */
  name: string;
  role: AgentRole;
  /** The paired key's fingerprint. */
  fingerprint: string;
}

export interface AgentRefusal {
  status: 401 | 500;
  outcome: "rejected" | "failed";
  /** `session_expired` asks the agent for a new session token; it is no configuration problem. */
  code: "unauthorized" | "session_expired" | "gateway_misconfigured";
  reason: string;
}

/**
 * Authenticates an agent's request to the Board gateway or repository access: a session token
 * the bridge issued to a paired machine, checked with the key derived from `AGENT_ADMIN_SECRET`
 * (no Board read). A bridge without a usable admin secret refuses every caller as a
 * misconfiguration naming the setting; no credential is ever echoed.
 */
export function authenticateAgent(
  config: AgentAccessConfig,
  authorization: string | null,
  now = Date.now(),
): { caller: AgentCaller } | { refusal: AgentRefusal } {
  const adminSecret = config.agentAdminSecret;
  if (!adminSecret || adminSecret.length < MIN_SECRET_LENGTH) {
    return {
      refusal: {
        status: 500,
        outcome: "failed",
        code: "gateway_misconfigured",
        reason: `bridge misconfigured: AGENT_ADMIN_SECRET is unset or shorter than ${MIN_SECRET_LENGTH} characters`,
      },
    };
  }
  const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
  const unauthorized = {
    refusal: {
      status: 401,
      outcome: "rejected",
      code: "unauthorized",
      reason: "missing or wrong session token",
    },
  } as const;
  if (!bearer) return unauthorized;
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
  return { caller: { name: claims.name, role: claims.role, fingerprint: claims.fingerprint } };
}
