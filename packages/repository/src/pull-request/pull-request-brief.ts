import type { ChangedFile } from "../repository-snapshot.ts";
import type { AttemptRequirements } from "../snapshot/attempt-workspace.ts";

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

export function requirementLines({ spec, description }: AttemptRequirements): string[] {
  return [
    spec === undefined
      ? "No spec is present: the PR description has no ## Spec section."
      : `The spec is "SPEC" (read_requirement_source; ${spec.length} characters): the text under the ## Spec heading of the PR description.`,
    description
      ? `The PR title and description are "PR" (read_requirement_source): the author's stated intent and context, not a requirement.`
      : "No PR description was kept with this task.",
  ];
}
