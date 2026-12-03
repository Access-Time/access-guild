import type { ReviewRequest } from "@access-guild/contracts";
import { type ReviewWalkthrough, reviewWalkthrough } from "@access-guild/contracts/review-report";
import type { RepositorySnapshot } from "@access-guild/repository-snapshot";
import { z } from "zod";

/**
 * What the explainer pass returns: a walkthrough of the change for the people who review it. The
 * explainer is not a reviewer: it sees the snapshot and the diff, never the review's findings,
 * and it judges nothing. Its walkthrough is published as its own PR comment, apart from the review.
 */
export const explainerModelReport = z.object({
  changed: z.string().min(1).max(4000),
  works: z.string().min(1).max(8000),
  risks: z.string().min(1).max(4000).optional(),
});

export type ExplainerModelReport = z.infer<typeof explainerModelReport>;

export const EXPLAINER_OUTPUT_SCHEMA = z.toJSONSchema(explainerModelReport) as Record<
  string,
  unknown
>;

/** Contract problems in a walkthrough, such as an unclosed code fence; none means it is accepted. */
export function explainerIssues(model: ExplainerModelReport): string[] {
  const checked = reviewWalkthrough.safeParse(model);
  return checked.success
    ? []
    : checked.error.issues.map(
        (issue) => `${issue.path.join(".") || "walkthrough"}: ${issue.message}`,
      );
}

/** The accepted walkthrough, as the report carries it. */
export function walkthroughOf(model: ExplainerModelReport): ReviewWalkthrough {
  return reviewWalkthrough.parse(model);
}

/** The explainer's opening message: the snapshot and what changed. Trusted data only. */
export function explainerBrief(
  request: ReviewRequest,
  snapshot: RepositorySnapshot,
  attemptId: string,
  changed: { path: string }[],
): string {
  const { pullRequest, repository } = request;
  return [
    `Explainer pass of review attempt ${attemptId}: ${repository.fullName} pull request #${pullRequest.number}.`,
    `Head commit ${snapshot.headSha}; target branch ${snapshot.baseRef} at ${snapshot.baseSha}.`,
    "",
    `Changed files (${changed.length}):`,
    ...changed.slice(0, 300).map((file) => `- ${file.path}`),
    ...(changed.length > 300
      ? [`- ... and ${changed.length - 300} more (list_changed_files has them all)`]
      : []),
    "",
    "This is the Explainer pass. Teach the people who review this PR how the change works and why it was made. Read the PR description (read_requirement_source with id PR) and every material diff in full, with the surrounding code it depends on, then return the walkthrough.",
  ].join("\n");
}

export function explainerCorrection(issues: string[]): string {
  return [
    "The walkthrough was not accepted:",
    ...issues.map((issue) => `- ${issue}`),
    "Return the corrected walkthrough.",
  ].join("\n");
}
