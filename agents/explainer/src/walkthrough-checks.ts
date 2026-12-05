import { type ReadEntry, readCoverage } from "@access-guild/agent-runtime/read-log";
import type { Walkthrough, WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import type { ChangedFile } from "@access-guild/repository";
import type { PullRequestFacts } from "@access-guild/repository/pull-request-workspace";

export const EXPLAINER = "explainer";

const MAX_UNREAD_LISTED = 20;

export type WalkthroughReportFields = Omit<WalkthroughReport, "schema" | "binding">;

export function walkthroughIssues(reads: ReadEntry[], { changed }: PullRequestFacts): string[] {
  const unread = unreadDiffs(reads, changed);
  if (unread.length === 0) return [];
  const listed = unread.slice(0, MAX_UNREAD_LISTED).join(", ");
  const more =
    unread.length > MAX_UNREAD_LISTED ? ` and ${unread.length - MAX_UNREAD_LISTED} more` : "";
  return [
    `read the whole diff of every changed material file with read_diff, paging with nextOffset until it is null; not read in full: ${listed}${more}`,
  ];
}

export function walkthroughResult(
  walkthrough: Walkthrough,
  { facts, sessions }: { facts: PullRequestFacts; sessions: string[] },
): WalkthroughReportFields {
  const { ci } = facts.snapshot;
  return {
    walkthrough,
    externalEvidence: ci ? [{ kind: "ci", source: ci.source, summary: ci.summary }] : [],
    sessions,
  };
}

function unreadDiffs(reads: ReadEntry[], changed: ChangedFile[]): string[] {
  const own = reads.filter((read) => read.agent === EXPLAINER);
  return changed
    .filter((file) => file.readability === "material")
    .filter((file) => readCoverage(own, file.path, "diff") !== "complete")
    .map((file) => file.path);
}
