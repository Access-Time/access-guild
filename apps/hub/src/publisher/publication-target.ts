import type { ReviewRequest } from "@access-guild/contracts";
import type { Doc } from "../../convex/_generated/dataModel.js";
import type { TaskKind } from "../../convex/schema.ts";
import type { GitHubApp } from "../github/github-app.ts";

type Publication = NonNullable<Doc<"tasks">["publication"]>;

export type PublicationCause = NonNullable<Publication["cause"]>;
export type Delivered = NonNullable<Publication["delivered"]>;

export type PublicationTask = {
  taskId: string;
  kind: TaskKind;
  request: ReviewRequest;
  result: { sha256: string; attempt: string };
  supersededBy?: { head: string };
};

export type PublicationLog = (entry: Record<string, unknown>) => void;

export interface GitHubSession {
  github: GitHubApp;
  token: string;
}

export interface PublicationTarget {
  task: PublicationTask;
  marker: string;
  log: PublicationLog;
  connect: () => Promise<GitHubSession>;
  checkPullRequest: (session: GitHubSession) => Promise<void>;
  checkNotSuperseded: () => void;
}

export class NotPublished extends Error {
  readonly status: "withheld" | "failed";
  readonly publicationCause: PublicationCause;

  constructor(status: "withheld" | "failed", cause: PublicationCause, reason: string) {
    super(reason);
    this.status = status;
    this.publicationCause = cause;
  }
}

export const withheld = (cause: PublicationCause, reason: string) =>
  new NotPublished("withheld", cause, reason);

export const failed = (cause: PublicationCause, reason: string) =>
  new NotPublished("failed", cause, reason);
