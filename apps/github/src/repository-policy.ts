/**
 * Which repositories the factory reviews (`GITHUB_ALLOWED_REPOSITORIES`). An entry is either one
 * repository, `owner/name`, or every repository of an account, `owner/*`. For an `owner/*`
 * entry, the App installation on that account decides which repositories are reachable.
 * Names are compared case-insensitively, as GitHub does.
 */

const ENTRY = /^[A-Za-z0-9_.-]+\/(?:[A-Za-z0-9_.-]+|\*)$/;
const WILDCARD = "/*";

export class RepositoryPolicyError extends Error {}

/** Parses the comma- or space-separated setting; refuses anything but `owner/name` and `owner/*`. */
export function parseAllowedRepositories(value: string): string[] {
  const entries = value.split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0 || !entries.every((entry) => ENTRY.test(entry))) {
    throw new RepositoryPolicyError(
      "GITHUB_ALLOWED_REPOSITORIES must list owner/name or owner/* entries",
    );
  }
  return entries;
}

/** Whether the policy enables the repository `owner/name`, by its exact entry or its owner's `owner/*`. */
export function isRepositoryEnabled(allowed: readonly string[], fullName: string): boolean {
  const name = fullName.toLowerCase();
  const owner = name.split("/")[0];
  return allowed.some((entry) => {
    const lower = entry.toLowerCase();
    return lower.endsWith(WILDCARD) ? lower.slice(0, -WILDCARD.length) === owner : lower === name;
  });
}

/** The policy's single-repository entries, `owner/name`. */
export function enabledRepositoryEntries(allowed: readonly string[]): string[] {
  return allowed.filter((entry) => !entry.endsWith(WILDCARD));
}

/** The accounts whose every repository the policy enables (`owner/*`), by owner login. */
export function enabledOwners(allowed: readonly string[]): string[] {
  return allowed
    .filter((entry) => entry.endsWith(WILDCARD))
    .map((entry) => entry.slice(0, -WILDCARD.length));
}
