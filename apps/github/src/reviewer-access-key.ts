import { createHash, timingSafeEqual } from "node:crypto";

/** A random key of this length is far beyond guessing; shorter values are refused. */
const MIN_KEY_LENGTH = 32;

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Checks a request's `Authorization` against `REVIEWER_ACCESS_KEY`, in constant time: null when
 * it is the reviewer, else the answer to refuse with. An unset or short key refuses every caller
 * as a bridge misconfiguration naming the setting; the key itself is never echoed.
 */
export function reviewerAccessRefusal(
  key: string | undefined,
  authorization: string | null,
): { status: 401 | 500; outcome: "rejected" | "failed"; reason: string } | null {
  if (!key || key.length < MIN_KEY_LENGTH) {
    return {
      status: 500,
      outcome: "failed",
      reason: `bridge misconfigured: REVIEWER_ACCESS_KEY is unset or shorter than ${MIN_KEY_LENGTH} characters`,
    };
  }
  if (!authorization || !timingSafeEqual(digest(authorization), digest(`Bearer ${key}`))) {
    return { status: 401, outcome: "rejected", reason: "missing or wrong reviewer access key" };
  }
  return null;
}
