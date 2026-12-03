import { timingSafeEqual } from "node:crypto";
import { operatorKeyLabel, readCredential } from "./credentials.ts";

export interface OperatorPrincipal {
  authenticator: string;
  principalId: string;
  principalType: "service";
  attributes: Record<string, string>;
}

/**
 * Admits only requests carrying the operator bearer key of `agent` (e.g. `reviewer`). The key
 * is reread per request so rotation needs no rebuild, and it never leaves this function. A
 * missing, unreadable or empty key file is a configuration error, never a silent rejection.
 */
export function authenticateOperator(
  request: Request,
  keyFile: string,
  agent: string,
): OperatorPrincipal | null {
  const expected = Buffer.from(readCredential(keyFile, operatorKeyLabel(agent)));
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const provided = Buffer.from(header.slice("Bearer ".length));
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return {
    authenticator: "operator-bearer",
    principalId: "local-operator",
    principalType: "service",
    attributes: {},
  };
}
