import type { Id } from "../../convex/_generated/dataModel.js";
import type { Admission, AdmissionIntake } from "./admission.ts";
import type { GitHubApp } from "./github-app.ts";

const NOTICE_PERMISSIONS = { pull_requests: "write" } as const;

export interface GatedAuthor {
  author: string;
  permission: string;
  superseded: Id<"tasks">[];
}

type NoticeResult = "posted" | "exists" | `failed: ${string}`;

export async function gateAuthor(
  github: GitHubApp,
  intake: AdmissionIntake,
  draft: boolean,
  gated: GatedAuthor,
): Promise<Admission> {
  const notice = draft ? {} : { notice: await postNotice(github, intake) };
  return {
    status: 200,
    outcome: "ignored",
    details: { reason: "author has no write access", ...gated, ...notice },
  };
}

function noticeMarker(repository: string, pullRequest: number): string {
  return `access-guild:write-access-notice repository=${repository} pr=${pullRequest}`;
}

function noticeBody(repository: string, pullRequest: number): string {
  return [
    `<!-- ${noticeMarker(repository, pullRequest)} -->`,
    "The PR author does not have write access to this repository, so the hub starts no review or walkthrough automatically for this pull request.",
    "",
    "A person with write access can comment `/review` to start a review or `/explain` to start a walkthrough of the current head. Each new head needs a new comment.",
  ].join("\n");
}

async function postNotice(
  github: GitHubApp,
  { installationId, repository, number }: AdmissionIntake,
): Promise<NoticeResult> {
  try {
    const token = await github.installationToken(installationId, repository.id, NOTICE_PERMISSIONS);
    const bot = await github.botLogin();
    const marker = noticeMarker(repository.fullName, number);
    const found = await github.findOwnIssueComment(token, repository.fullName, number, bot, marker);
    if (found !== undefined) return "exists";
    await github.createIssueComment(
      token,
      repository.fullName,
      number,
      noticeBody(repository.fullName, number),
    );
    return "posted";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}
