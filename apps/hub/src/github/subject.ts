import type { GitHubPullRequest } from "@access-guild/contracts/subjects/github-pull-request";
import type { SubjectIdentity } from "../board/subject-identity.ts";

const RETRY_ACTION = "reopened";

export function gitHubPullRequestKey(repositoryId: number, number: number): string {
  return `github:${repositoryId}:pr:${number}`;
}

export function gitHubPullRequestIdentity(subject: GitHubPullRequest): SubjectIdentity {
  return {
    subjectKey: gitHubPullRequestKey(subject.repository.id, subject.pullRequest.number),
    version: subject.pullRequest.head.sha,
    deliveryId: subject.webhook.deliveryId,
    asksRetry: subject.webhook.action === RETRY_ACTION,
  };
}
