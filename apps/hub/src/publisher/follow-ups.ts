import type { ReviewFinding, StoredReviewReport } from "@access-guild/contracts/review-report";
import type { PreviousReview } from "../board/previous-review.ts";
import { withheld } from "./publication-target.ts";

export type ClosedFollowUp = { earlier: PreviousReview["findings"][number]; reason: string };

export interface FollowUps {
  previous: { headSha: string; url: string };
  resolved: ClosedFollowUp[];
  withdrawn: ClosedFollowUp[];
  stillOpen: ReviewFinding[];
}

export type PreviousReviewLookup = () => Promise<PreviousReview | null>;

export async function followUpsOf(
  report: StoredReviewReport,
  lookup: PreviousReviewLookup,
): Promise<FollowUps | undefined> {
  const stillOpen = report.findings.filter((finding) => finding.earlier !== undefined);
  const resolved = report.resolved ?? [];
  const withdrawn = report.withdrawn ?? [];
  if (stillOpen.length + resolved.length + withdrawn.length === 0) return undefined;
  const previous = await previousReviewOf(lookup);
  if (previous === null) {
    throw withheld("report", "the report has follow-ups, but the task has no Previous review");
  }
  const earlier = new Map(previous.findings.map((finding) => [finding.id, finding]));
  const unknown = [
    ...stillOpen.map((finding) => finding.earlier ?? ""),
    ...resolved.map((entry) => entry.earlier),
    ...withdrawn.map((entry) => entry.earlier),
  ].find((id) => !earlier.has(id));
  if (unknown !== undefined) {
    throw withheld(
      "report",
      `the report follows up ${unknown}, which the Previous review does not have`,
    );
  }
  const closed = (entries: readonly { earlier: string; reason: string }[]) =>
    entries.flatMap(({ earlier: id, reason }) => {
      const finding = earlier.get(id);
      return finding === undefined ? [] : [{ earlier: finding, reason }];
    });
  return {
    previous: { headSha: previous.headSha, url: previous.url },
    resolved: closed(resolved),
    withdrawn: closed(withdrawn),
    stillOpen,
  };
}

async function previousReviewOf(lookup: PreviousReviewLookup): Promise<PreviousReview | null> {
  try {
    return await lookup();
  } catch (error) {
    throw withheld(
      "report",
      `the Previous review could not be read: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}
