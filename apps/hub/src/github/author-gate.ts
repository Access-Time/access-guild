import type { Id } from "../../convex/_generated/dataModel.js";
import type { Admission, AdmissionIntake } from "./admission.ts";
import type { GitHubApp } from "./github-app.ts";
import { type Notice, postNotice } from "./notice.ts";

export interface GatedAuthor {
  author: string;
  permission: string;
  superseded: Id<"tasks">[];
}

export async function gateAuthor(
  github: GitHubApp,
  intake: AdmissionIntake,
  draft: boolean,
  gated: GatedAuthor,
): Promise<Admission> {
  const notice = draft
    ? {}
    : { notice: await postNotice(github, intake, writeAccessNotice(intake)) };
  return {
    status: 200,
    outcome: "ignored",
    details: { reason: "author has no write access", ...gated, ...notice },
  };
}

function writeAccessNotice({ repository, number }: AdmissionIntake): Notice {
  return {
    marker: `access-guild:write-access-notice repository=${repository.fullName} pr=${number}`,
    text: [
      "The PR author does not have write access to this repository, so the hub starts no review or walkthrough automatically for this pull request.",
      "",
      "A person with write access can comment `/review` to start a review or `/explain` to start a walkthrough of the current head. Each new head needs a new comment.",
    ],
  };
}
