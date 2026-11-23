import { createHmac, randomUUID } from "node:crypto";
import type { PullRequestFixture } from "./github-double.ts";

export const WEBHOOK_SECRET = "webhook-secret-for-tests-0123456789";

/** A `pull_request` payload as GitHub sends it to an App, trimmed to fields the bridge may read. */
export function pullRequestEvent(
  pr: PullRequestFixture,
  options: { action?: string; installationId?: number } = {},
): Record<string, unknown> {
  const fullName = `${pr.owner}/${pr.repo}`;
  const headRepo = pr.fork
    ? { id: pr.fork.id, full_name: pr.fork.fullName, fork: true }
    : { id: pr.repositoryId, full_name: fullName, fork: false };
  return {
    action: options.action ?? "opened",
    number: pr.number,
    pull_request: {
      number: pr.number,
      html_url: `https://github.com/${fullName}/pull/${pr.number}`,
      state: pr.state ?? "open",
      draft: pr.draft ?? false,
      body: pr.body ?? null,
      head: { sha: pr.headSha, ref: pr.headRef ?? "feature", repo: headRepo },
      base: { sha: pr.baseSha, ref: pr.baseRef ?? "main", repo: { id: pr.repositoryId } },
    },
    repository: {
      id: pr.repositoryId,
      name: pr.repo,
      full_name: fullName,
      owner: { login: pr.owner },
      html_url: `https://github.com/${fullName}`,
    },
    installation: { id: options.installationId ?? 77 },
    sender: { login: "octocat", type: "User" },
  };
}

/** A GitHub account as webhook payloads describe it: an ordinary user or an App's bot account. */
export interface Commenter {
  login: string;
  id: number;
  type?: "User" | "Bot";
}

export interface CommentOptions {
  action?: "created" | "edited" | "deleted";
  commentId: number;
  body: string;
  author: Commenter;
  /** The App the comment was posted through, as GitHub records it on comments Apps create. */
  viaApp?: { id: number; clientId?: string; slug: string };
  /** `false` for a comment on a plain issue rather than a pull request. */
  onPullRequest?: boolean;
  installationId?: number;
}

/** An `issue_comment` payload as GitHub sends it to an App; PR conversation comments use it. */
export function issueCommentEvent(
  pr: PullRequestFixture,
  options: CommentOptions,
): Record<string, unknown> {
  const fullName = `${pr.owner}/${pr.repo}`;
  const kind = options.onPullRequest === false ? "issues" : "pull";
  const issueUrl = `https://github.com/${fullName}/${kind}/${pr.number}`;
  const user = {
    login: options.author.login,
    id: options.author.id,
    type: options.author.type ?? "User",
  };
  return {
    action: options.action ?? "created",
    issue: {
      number: pr.number,
      html_url: issueUrl,
      state: pr.state ?? "open",
      // The PR's author, never the commenter: authority must come from the comment's author.
      user: { login: "pr-author", id: 9001, type: "User" },
      ...(options.onPullRequest === false
        ? {}
        : { pull_request: { url: `https://api.github.com/repos/${fullName}/pulls/${pr.number}` } }),
    },
    comment: {
      id: options.commentId,
      html_url: `${issueUrl}#issuecomment-${options.commentId}`,
      body: options.body,
      user,
      author_association: "OWNER",
      performed_via_github_app: options.viaApp
        ? {
            id: options.viaApp.id,
            slug: options.viaApp.slug,
            ...(options.viaApp.clientId ? { client_id: options.viaApp.clientId } : {}),
            node_id: "A_test",
            name: options.viaApp.slug,
            owner: { login: pr.owner },
          }
        : null,
    },
    repository: {
      id: pr.repositoryId,
      name: pr.repo,
      full_name: fullName,
      owner: { login: pr.owner },
      html_url: `https://github.com/${fullName}`,
    },
    installation: { id: options.installationId ?? 77 },
    sender: user,
  };
}

export function sign(body: string | Uint8Array, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface DeliveryOptions {
  event?: string;
  deliveryId?: string;
  /** Overrides the signature header; `null` omits it. */
  signature?: string | null;
}

const isComment = (payload: unknown) =>
  typeof payload === "object" && payload !== null && "comment" in payload;

/** A webhook delivery as GitHub posts it: the body bytes and the headers signed over them. */
export function delivery(payload: unknown, options: DeliveryOptions = {}): Request {
  const body = JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    "user-agent": "GitHub-Hookshot/test",
    "x-github-event": options.event ?? (isComment(payload) ? "issue_comment" : "pull_request"),
    "x-github-delivery": options.deliveryId ?? randomUUID(),
  });
  const signature = options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set("x-hub-signature-256", signature);
  return new Request("https://bridge.test/api/github/webhook", { method: "POST", headers, body });
}
