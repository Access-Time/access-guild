import { EveConfigError, type EveSessions, EveSessionUnavailable } from "./eve-session.ts";
import {
  AttemptStopped,
  type ReviewAnalysis,
  ReviewAnalysisError,
  ReviewSessionUnavailable,
} from "./review-worker.ts";

/**
 * Placeholder behind the review analysis seam, until the real general review (PR review analysis
 * spec, ticket 04/01) replaces it with the same {@link ReviewAnalysis} signature. It proves the
 * lifecycle around analysis: one fresh Eve session per attempt, tagged with the attempt, a real
 * model turn only after the claim, a recovered attempt reattaching to its own session instead of
 * reasoning again, obsolete turns cancelled, and a contract-valid report. It inspects no code, so
 * its report is honestly INCOMPLETE with no findings; it must never be presented as a review.
 */
export function placeholderAnalysis(sessions: EveSessions): ReviewAnalysis {
  return async ({ request, attemptId, signal, recordSession, resume }) => {
    const { repository, pullRequest } = request;
    const target = `${repository.fullName}#${pullRequest.number} at ${pullRequest.head.sha}`;
    // A claim lost (supersession, takeover) or a spent deadline makes the turn obsolete: stop its
    // inference. A reviewer that is only shutting down leaves it for recovery to resume.
    const cancelWhenObsolete = (sessionId: string) => {
      const obsolete = () => {
        if (signal.reason instanceof AttemptStopped && signal.reason.why !== "stopping") {
          sessions.cancel(sessionId).catch(() => {});
        }
      };
      if (signal.aborted) obsolete();
      else signal.addEventListener("abort", obsolete, { once: true });
    };
    const resumed = resume?.sessions.at(-1);
    const reasoning = () => {
      if (resumed) {
        cancelWhenObsolete(resumed);
        return sessions.resume(resumed, signal);
      }
      return sessions.start(
        [
          `Review attempt ${attemptId} for ${target} (base ${pullRequest.base.sha}).`,
          "Review analysis is not available in this factory release, so no code is provided or inspected.",
          "Reply with one sentence naming the repository, pull request and commit this attempt concerns.",
        ].join("\n"),
        attemptId,
        signal,
        (sessionId) => {
          recordSession(sessionId);
          cancelWhenObsolete(sessionId);
        },
      );
    };
    const turn = await reasoning().catch((error: unknown) => {
      if (error instanceof EveConfigError) throw new ReviewAnalysisError("config", error.message);
      if (error instanceof EveSessionUnavailable) throw new ReviewSessionUnavailable(error.message);
      throw error;
    });
    if (turn.outcome !== "completed") {
      // Eve's code and the session lead to the redacted local evidence; its message stays there.
      const ended = `Eve session ${turn.sessionId} ${turn.outcome ?? "ended unsettled"}`;
      if (turn.failure?.category === "auth") {
        throw new ReviewAnalysisError(
          "auth",
          `${ended} (${turn.failure.code}): the model provider refused the proxy's login; run \`pnpm factory login codex\``,
        );
      }
      const failure = turn.failure ? `${ended} (${turn.failure.code})` : ended;
      // A resumed turn that did not complete has nothing to continue: a fresh attempt follows.
      throw resumed ? new ReviewSessionUnavailable(failure) : new Error(failure);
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
