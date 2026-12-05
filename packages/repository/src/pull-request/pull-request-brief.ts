import type { ChangedFile } from "../repository-snapshot.ts";
import type {
  RetrievedRequirements,
  RetrievedSource,
} from "../requirements/requirement-sources.ts";

const MAX_LISTED_FILES = 300;

export function changedFileLines(changed: ChangedFile[]): string[] {
  const line = (file: ChangedFile) =>
    `- ${JSON.stringify(file.path)} (${file.status}${file.oldPath ? ` from ${JSON.stringify(file.oldPath)}` : ""}; ${file.readability}; +${file.additions ?? "?"} -${file.deletions ?? "?"}${file.reason ? `: ${file.reason}` : ""})`;
  return [
    `Changed files (${changed.length}):`,
    ...changed.slice(0, MAX_LISTED_FILES).map(line),
    ...(changed.length > MAX_LISTED_FILES
      ? [`- ... and ${changed.length - MAX_LISTED_FILES} more (list_changed_files has them all)`]
      : []),
  ];
}

export const requirementSourceLine = (source: RetrievedSource) =>
  source.status === "retrieved"
    ? `- ${source.id}: ${source.kind} ${source.url} (retrieved; ${source.text?.length ?? 0} characters${source.version?.truncated ? "; truncated at retrieval" : ""})`
    : `- ${source.id}: ${source.kind} ${source.url} (could not be read: ${source.detail})`;

export function descriptionLines({ description }: RetrievedRequirements): string[] {
  if (!description) return [];
  return [
    description.status === "retrieved"
      ? `The PR description is "PR" (author-stated intent, not a requirement).`
      : `The PR description could not be read: ${description.detail}.`,
  ];
}
