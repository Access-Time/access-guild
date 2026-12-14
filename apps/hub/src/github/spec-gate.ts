import type { AdmissionIntake } from "./admission.ts";
import type { GitHubApp } from "./github-app.ts";
import { type Notice, postNotice } from "./notice.ts";

export async function gateSpec(
  github: GitHubApp,
  intake: AdmissionIntake,
): Promise<Record<string, unknown>> {
  const notice = await postNotice(github, intake, specNotice(intake));
  return { reviewNotAdmitted: { reason: "no spec", notice } };
}

function specNotice({ repository, number }: AdmissionIntake): Notice {
  return {
    marker: `access-guild:spec-notice repository=${repository.fullName} pr=${number}`,
    text: [
      "This pull request has no `## Spec` section in its description, so the automatic review did not run. The walkthrough still runs.",
      "",
      "To continue, do one of these:",
      "",
      "- Add the approved spec under a `## Spec` heading in the description, then comment `/review`.",
      "- As a person with write access, comment `/review` to confirm a review without a spec.",
    ],
  };
}
