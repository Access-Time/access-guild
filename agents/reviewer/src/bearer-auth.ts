import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

export interface OperatorPrincipal {
  authenticator: string;
  principalId: string;
  principalType: "service";
  attributes: Record<string, string>;
}

function readOperatorKey(keyFile: string): Buffer {
  try {
    return Buffer.from(readFileSync(keyFile, "utf8").trim());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`Reviewer operator key is unreadable (${code}); run credential bootstrap.`);
  }
}

/**
 * Admits only requests carrying the operator bearer key. The key is reread per
 * request so rotation needs no rebuild, and it never leaves this function.
 */
export function authenticateOperator(request: Request, keyFile: string): OperatorPrincipal | null {
  const expected = readOperatorKey(keyFile);
  const header = request.headers.get("authorization") ?? "";
  if (expected.length === 0 || !header.startsWith("Bearer ")) return null;
  const provided = Buffer.from(header.slice("Bearer ".length));
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return {
    authenticator: "operator-bearer",
    principalId: "local-operator",
    principalType: "service",
    attributes: {},
  };
}
