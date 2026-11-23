/**
 * Scans a byte stream for secret values without ever echoing them. Returns the
 * labels of the secrets found. Handles values split across chunk boundaries.
 */
export async function scanForSecrets(
  source: AsyncIterable<Buffer | string>,
  secrets: Record<string, string>,
): Promise<string[]> {
  const needles = Object.entries(secrets).map(([label, value]) => {
    if (value.length === 0) throw new Error(`Secret "${label}" is empty; refusing to scan.`);
    return { label, bytes: Buffer.from(value) };
  });
  const overlap = Math.max(...needles.map((needle) => needle.bytes.length)) - 1;
  const found = new Set<string>();
  let tail = Buffer.alloc(0);
  for await (const chunk of source) {
    const window = Buffer.concat([tail, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    for (const needle of needles) if (window.includes(needle.bytes)) found.add(needle.label);
    tail = window.subarray(Math.max(0, window.length - overlap));
  }
  return needles.filter((needle) => found.has(needle.label)).map((needle) => needle.label);
}
