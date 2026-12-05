import type { GitHubApp } from "./github-app.ts";

const DISMISSAL_PERMISSIONS = { pull_requests: "write" } as const;

export interface ApprovalScope {
  installationId: number;
  repository: { id: number; fullName: string };
  number: number;
  readToken: string;
}

export async function dismissObsoleteApprovals(
  github: GitHubApp,
  scope: ApprovalScope,
  head: string,
): Promise<number[]> {
  const { fullName } = scope.repository;
  const bot = await github.botLogin();
  const obsolete = (
    await github.pullRequestReviews(scope.readToken, fullName, scope.number)
  ).filter(
    (review) =>
      review.author?.login === bot && review.state === "APPROVED" && review.commitId !== head,
  );
  if (obsolete.length === 0) return [];
  const token = await github.installationToken(
    scope.installationId,
    scope.repository.id,
    DISMISSAL_PERMISSIONS,
  );
  for (const review of obsolete) {
    await github.dismissReview(
      token,
      fullName,
      scope.number,
      review.id,
      `The PR moved to \`${head.slice(0, 7)}\`; this approval covers \`${review.commitId.slice(0, 7)}\` only. The App reviews the new head before it approves again.`,
    );
  }
  return obsolete.map((review) => review.id);
}
