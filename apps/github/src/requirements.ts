import {
  MAX_REQUIREMENT_REFERENCES,
  type RequirementReference,
  requirementReference,
} from "@access-guild/contracts";

/** GitHub's closing keywords, then `#N`, `owner/repo#N` or an issue URL. */
const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:([\w.-]+\/[\w.-]+))?#(\d+)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+))/gi;
/** A line that labels what follows as a specification: `Spec: <url>`, `- **Requirements:** <url>`. */
const LABELLED_LINE =
  /^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:specs?|specification|requirements?|prd|design(?: doc)?)(?:\*\*|__)?\s*:/i;
/** A Markdown link whose text names a specification: `[the spec](<url>)`. */
const LABELLED_LINK = /\[([^\]]*\b(?:specs?|specification|requirements?)\b[^\]]*)\]\((\S+?)\)/gi;
const URL = /https?:\/\/[^\s<>()`"']+/g;

const trimUrl = (url: string) => url.replace(/[.,;:!?]+$/, "");

/**
 * Requirement sources the PR description identifies: issues it closes by GitHub's keywords and
 * links it explicitly labels as specifications. Other URLs are not requirements. References are
 * preserved, not fetched; no description template is required, so none found is normal.
 */
export function requirementReferences(
  body: string | null,
  repositoryFullName: string,
): RequirementReference[] {
  const found: RequirementReference[] = [];
  const add = (candidate: RequirementReference) => {
    if (found.length >= MAX_REQUIREMENT_REFERENCES) return;
    if (found.some((reference) => reference.url === candidate.url)) return;
    if (requirementReference.safeParse(candidate).success) found.push(candidate);
  };

  for (const line of (body ?? "").split(/\r?\n/)) {
    for (const match of line.matchAll(CLOSING)) {
      const repository = match[1] ?? match[3] ?? repositoryFullName;
      const number = Number(match[2] ?? match[4]);
      add({
        kind: "issue",
        repository,
        number,
        url: `https://github.com/${repository}/issues/${number}`,
      });
    }
    if (LABELLED_LINE.test(line)) {
      for (const [url] of line.matchAll(URL)) add({ kind: "link", url: trimUrl(url) });
    }
    for (const match of line.matchAll(LABELLED_LINK)) {
      const url = match[2]?.match(URL)?.[0];
      if (url) add({ kind: "link", url: trimUrl(url) });
    }
  }
  return found;
}
