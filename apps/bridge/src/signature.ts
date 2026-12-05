import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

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
