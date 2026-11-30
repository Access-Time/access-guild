import { readFileSync } from "node:fs";

/** Mounted secret files the reviewer reads at use time (Compose secrets). */
export const DEFAULT_SECRET_FILES = {
  modelKey: "/run/secrets/reviewer_model_key",
  operatorKey: "/run/secrets/reviewer_eve_key",
  /**
   * Reviewer access key: the GitHub bridge accepts it for the Board gateway and for repository
   * access to held review tasks. The reviewer holds no Board credential.
   */
  bridgeKey: "/run/secrets/reviewer_bridge_key",
} as const;

/**
 * Reads a mounted credential at use time and fails closed when it is missing, unreadable or
 * empty. The error names the credential and the errno, never the value; diagnostics classify
 * "<label> is unreadable|empty" as a configuration failure.
 */
export function readCredential(file: string, label: string): string {
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`${label} is unreadable (${code}); run credential bootstrap.`);
  }
  if (value.length === 0) throw new Error(`${label} is empty; run credential bootstrap.`);
  return value;
}
