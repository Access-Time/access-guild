import { createHash, timingSafeEqual } from "node:crypto";
import type { BridgeConfig } from "./admission.ts";

/** Vercel recommends a random `CRON_SECRET` of at least 16 characters. */
const MIN_SECRET_LENGTH = 16;

/** Who started a run of a scheduled route: Vercel's scheduler, or the operator. */
export type RunKind = "scheduled" | "operator";

/** Vercel's scheduler marks its invocations; anything else authenticated is the operator. */
export function runKind(request: Request): RunKind {
  return request.headers.has("x-vercel-cron-schedule") ? "scheduled" : "operator";
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Why a scheduled route refuses a request, or null when it carries the deployment's
 * `CRON_SECRET` as `Authorization: Bearer <secret>`, as Vercel sends it to cron jobs. Compared in
 * constant time; never echoes the secret.
 */
export function scheduledRunRefusal(
  request: Request,
  config: BridgeConfig,
): { status: 401 | 500; outcome: "rejected" | "failed"; reason: string } | null {
  const secret = config.reconciliationSecret;
  if (!secret) {
    return {
      status: 500,
      outcome: "failed",
      reason: "bridge misconfigured: CRON_SECRET is not set",
    };
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return {
      status: 500,
      outcome: "failed",
      reason: `bridge misconfigured: CRON_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
    };
  }
  const header = request.headers.get("authorization");
  if (header === null || !timingSafeEqual(digest(header), digest(`Bearer ${secret}`))) {
    return { status: 401, outcome: "rejected", reason: "missing or wrong reconciliation secret" };
  }
  return null;
}
