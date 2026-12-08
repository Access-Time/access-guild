import { GITHUB_PULL_REQUEST } from "@access-guild/contracts/subjects/github-pull-request";
import type { Subject } from "@access-guild/contracts/task-request";
import { gitHubPullRequestIdentity } from "../github/subject.ts";

export interface SubjectVersion {
  subjectKey: string;
  version: string;
}

export interface SubjectIdentity extends SubjectVersion {
  deliveryId: string;
  asksRetry: boolean;
}

export function subjectIdentity(subject: Subject): SubjectIdentity {
  switch (subject.source) {
    case GITHUB_PULL_REQUEST:
      return gitHubPullRequestIdentity(subject);
  }
}
