import { readFileSync } from "node:fs";
import { EvidenceStore, retentionDays } from "./evidence-store.ts";

/** Reads secret values at use time; an unreadable file has nothing to leak. */
function readSecrets(files: Record<string, string>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [label, file] of Object.entries(files)) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) values[label] = value;
    } catch {
      // Missing or unreadable: the credential reader reports it as a config failure.
    }
  }
  return values;
}

/**
 * The agent's evidence store, on the volume named by `EVIDENCE_DIR`. It redacts the runtime
 * secrets in `secretFiles` (mounted files by label), read at write time.
 */
export function openEvidenceStore(
  secretFiles: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
): EvidenceStore {
  return new EvidenceStore({
    root: env.EVIDENCE_DIR ?? ".eve/evidence",
    secrets: () => readSecrets(secretFiles),
  });
}

/** Configured local diagnostic retention (`DIAGNOSTIC_RETENTION_DAYS`, default 30). */
export function configuredRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  return retentionDays(env.DIAGNOSTIC_RETENTION_DAYS);
}
