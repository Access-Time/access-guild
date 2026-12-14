import {
  MAX_REQUIREMENT_REFERENCES,
  type RequirementReference,
  requirementReference,
} from "@access-guild/contracts/subjects/github-pull-request";

const CLOSING =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:([\w.-]+\/[\w.-]+))?#(\d+)|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+))/gi;
const LABELLED_LINE =
  /^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:specs?|specification|requirements?|prd|design(?: doc)?)(?:\*\*|__)?\s*:/i;
const LABELLED_LINK = /\[([^\]]*\b(?:specs?|specification|requirements?)\b[^\]]*)\]\((\S+?)\)/gi;
const URL = /https?:\/\/[^\s<>()`"']+/g;

const trimUrl = (url: string) => url.replace(/[.,;:!?]+$/, "");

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

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const SPEC_HEADING = /^## spec[ \t]*$/i;
const SECTION_HEADING = /^##? /;

export function specSection(body: string | null): string | undefined {
  const lines = (body ?? "").replace(HTML_COMMENT, "").split(/\r?\n/);
  const start = lines.findIndex((line) => SPEC_HEADING.test(line));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => SECTION_HEADING.test(line));
  const spec = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return spec === "" ? undefined : spec;
}
