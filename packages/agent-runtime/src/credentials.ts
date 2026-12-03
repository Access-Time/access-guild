import { readFileSync } from "node:fs";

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

/** How errors name an agent's operator key, e.g. `Reviewer operator key` for `reviewer`. */
export function operatorKeyLabel(agent: string): string {
  return `${agent.charAt(0).toUpperCase()}${agent.slice(1)} operator key`;
}
