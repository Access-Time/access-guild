import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

/**
 * Checks GitHub's `X-Hub-Signature-256` over the exact body bytes received, before anything
 * parses them. Missing, malformed and mismatched signatures all fail the same way.
 */
export function verifyWebhookSignature(
  body: Uint8Array,
  header: string | null,
  secret: string,
): boolean {
  const received = header?.match(SIGNATURE)?.[1];
  if (!received) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(Buffer.from(received, "hex"), expected);
}
