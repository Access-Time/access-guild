import type { EveSessions } from "./eve-session.ts";
import type { ReviewAnalysis } from "./review-worker.ts";

/**
 * Placeholder behind the review analysis seam, until the real general review (PR review analysis
 * spec, ticket 04/01) replaces it with the same {@link ReviewAnalysis} signature. It proves the
 * lifecycle around analysis: one fresh Eve session per attempt, tagged with the attempt, a real
 * model turn only after the claim, and a contract-valid report. It inspects no code, so its
 * report is honestly INCOMPLETE with no findings; it must never be presented as a review.
 */
export function placeholderAnalysis(sessions: EveSessions): ReviewAnalysis {
  return async ({ request, attemptId, signal }) => {
    const { repository, pullRequest } = request;
    const target = `${repository.fullName}#${pullRequest.number} at ${pullRequest.head.sha}`;
    const turn = await sessions(
      [
        `Review attempt ${attemptId} for ${target} (base ${pullRequest.base.sha}).`,
        "Review analysis is not available in this factory release, so no code is provided or inspected.",
        "Reply with one sentence naming the repository, pull request and commit this attempt concerns.",
      ].join("\n"),
      attemptId,
      signal,
    );
    if (turn.outcome !== "completed") {
      throw new Error(`Eve session ${turn.sessionId} ${turn.outcome ?? "ended unsettled"}`);
    }
    return {
      verdict: "INCOMPLETE",
      confidence: {
        score: 1,
        rationale: "No code was inspected, so there is no basis for confidence in the change.",
      },
      explanation: `Placeholder review attempt for ${target}: the review lifecycle ran, but review analysis is not built yet, so the change was not examined.`,
      coverage: { standards: "not-performed", spec: "not-performed" },
      findings: [],
      limitations: [
        "Code was not inspected: review analysis is a placeholder until the general review is delivered.",
      ],
      sessions: [turn.sessionId],
    };
  };
}
