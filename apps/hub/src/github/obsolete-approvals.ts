import type { GitHubApp } from "./github-app.ts";

const DISMISSAL_PERMISSIONS = { pull_requests: "write" } as const;

export interface ApprovalScope {
  installationId: number;
  repositoryId: number;
  repository: string;
  pr: number;
}

export async function dismissObsoleteApprovals(
  github: GitHubApp,
  scope: ApprovalScope,
  head: string,
): Promise<number[]> {
  const readToken = await github.installationToken(scope.installationId, scope.repositoryId);
  const bot = await github.botLogin();
  const obsolete = (await github.pullRequestReviews(readToken, scope.repository, scope.pr)).filter(
    (review) =>
      review.author?.login === bot && review.state === "APPROVED" && review.commitId !== head,
  );
  if (obsolete.length === 0) return [];
  const token = await github.installationToken(
    scope.installationId,
    scope.repositoryId,
    DISMISSAL_PERMISSIONS,
  );
  for (const review of obsolete) {
    await github.dismissReview(
      token,
      scope.repository,
      scope.pr,
      review.id,
      `The PR moved to \`${head.slice(0, 7)}\`; this approval covers \`${review.commitId.slice(0, 7)}\` only. The App reviews the new head before it approves again.`,
    );
  }
  return obsolete.map((review) => review.id);
}
