const ENTRY = /^[A-Za-z0-9_.-]+\/(?:[A-Za-z0-9_.-]+|\*)$/;
const WILDCARD = "/*";

export class RepositoryPolicyError extends Error {}

export function parseAllowedRepositories(value: string): string[] {
  const entries = value.split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0 || !entries.every((entry) => ENTRY.test(entry))) {
    throw new RepositoryPolicyError(
      "GITHUB_ALLOWED_REPOSITORIES must list owner/name or owner/* entries",
    );
  }
  return entries;
}

export function isRepositoryEnabled(allowed: readonly string[], fullName: string): boolean {
  const name = fullName.toLowerCase();
  const owner = name.split("/")[0];
  return allowed.some((entry) => {
    const lower = entry.toLowerCase();
    return lower.endsWith(WILDCARD) ? lower.slice(0, -WILDCARD.length) === owner : lower === name;
  });
}
