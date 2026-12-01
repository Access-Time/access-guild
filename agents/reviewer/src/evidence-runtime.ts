import { readFileSync } from "node:fs";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";
import { EvidenceStore, retentionDays } from "./evidence-store.ts";

/** Runtime secrets the evidence store redacts, by label, with their mounted files. */
function secretFiles(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    "model endpoint key": env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
    "reviewer operator key": env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey,
    "reviewer access key": env.BRIDGE_KEY_FILE ?? DEFAULT_SECRET_FILES.bridgeKey,
  };
}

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

/** The reviewer's evidence store, on the volume named by `EVIDENCE_DIR`. */
export function openEvidenceStore(env: NodeJS.ProcessEnv = process.env): EvidenceStore {
  const files = secretFiles(env);
  return new EvidenceStore({
    root: env.EVIDENCE_DIR ?? ".eve/evidence",
    secrets: () => readSecrets(files),
  });
}

/** Configured local diagnostic retention (`DIAGNOSTIC_RETENTION_DAYS`, default 30). */
export function configuredRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  return retentionDays(env.DIAGNOSTIC_RETENTION_DAYS);
}
