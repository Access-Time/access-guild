import type { AgentRole } from "@access-guild/contracts/agent-pairing";
import { MIN_SECRET_LENGTH, readSessionToken } from "./agent-credentials.ts";

export interface AgentAccessConfig {
  agentAdminSecret?: string | undefined;
}

export interface AgentCaller {
  name: string;
  role: AgentRole;
  fingerprint: string;
}

export interface AgentRefusal {
  status: 401 | 500;
  outcome: "rejected" | "failed";
  code: "unauthorized" | "session_expired" | "gateway_misconfigured";
  reason: string;
}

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
