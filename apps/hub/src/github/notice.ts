import type { AdmissionIntake } from "./admission.ts";
import type { GitHubApp } from "./github-app.ts";

const NOTICE_PERMISSIONS = { pull_requests: "write" } as const;

export type NoticeResult = "posted" | "exists" | `failed: ${string}`;

export interface Notice {
  marker: string;
  text: string[];
}

export async function postNotice(
  github: GitHubApp,
  { installationId, repository, number }: AdmissionIntake,
  { marker, text }: Notice,
): Promise<NoticeResult> {
  try {
    const token = await github.installationToken(installationId, repository.id, NOTICE_PERMISSIONS);
    const bot = await github.botLogin();
    const found = await github.findOwnIssueComment(token, repository.fullName, number, bot, marker);
    if (found !== undefined) return "exists";
    const body = [`<!-- ${marker} -->`, ...text].join("\n");
    await github.createIssueComment(token, repository.fullName, number, body);
    return "posted";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}
