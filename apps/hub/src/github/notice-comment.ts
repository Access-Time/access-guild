import type { GitHubApp } from "./github-app.ts";

const NOTICE_PERMISSIONS = { pull_requests: "write" } as const;

export type NoticeResult = "posted" | "exists" | `failed: ${string}`;

export interface NoticeTarget {
  installationId: number;
  repository: { id: number; fullName: string };
  number: number;
}

export function noticeMarker(repository: string, pullRequest: number): string {
  return `access-guild:write-access-notice repository=${repository} pr=${pullRequest}`;
}

export function noticeBody(repository: string, pullRequest: number): string {
  return [
    `<!-- ${noticeMarker(repository, pullRequest)} -->`,
    "The PR author does not have write access to this repository, so the hub starts no review or walkthrough automatically for this pull request.",
    "",
    "A person with write access can comment `/review` to start a review or `/explain` to start a walkthrough of the current head. Each new head needs a new comment.",
  ].join("\n");
}

export async function postNotice(github: GitHubApp, target: NoticeTarget): Promise<NoticeResult> {
  const { installationId, repository, number } = target;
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
