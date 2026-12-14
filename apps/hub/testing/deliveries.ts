import { createHmac, randomUUID } from "node:crypto";
import {
  DEFAULT_PULL_REQUEST_BODY,
  DEFAULT_PULL_REQUEST_TITLE,
  type PullRequestFixture,
} from "./github-double.ts";
import { WEBHOOK_SECRET } from "./github-environment.ts";
import type { HubTest } from "./hub.ts";

export const WEBHOOK_PATH = "/github/webhook";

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
      title: pr.title ?? DEFAULT_PULL_REQUEST_TITLE,
      body: pr.body === undefined ? DEFAULT_PULL_REQUEST_BODY : pr.body,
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

export function issueCommentEvent(
  pr: PullRequestFixture,
  comment: { id: number; body: string; sender: string },
  options: { action?: string; onPullRequest?: boolean; installationId?: number } = {},
): Record<string, unknown> {
  const fullName = `${pr.owner}/${pr.repo}`;
  const onPullRequest = options.onPullRequest ?? true;
  return {
    action: options.action ?? "created",
    issue: {
      number: pr.number,
      html_url: `https://github.com/${fullName}/${onPullRequest ? "pull" : "issues"}/${pr.number}`,
      state: pr.state ?? "open",
      ...(onPullRequest
        ? { pull_request: { url: `https://api.github.com/repos/${fullName}/pulls/${pr.number}` } }
        : {}),
    },
    comment: {
      id: comment.id,
      body: comment.body,
      html_url: `https://github.com/${fullName}/pull/${pr.number}#issuecomment-${comment.id}`,
      user: { login: comment.sender, type: "User" },
    },
    repository: {
      id: pr.repositoryId,
      name: pr.repo,
      full_name: fullName,
      owner: { login: pr.owner },
      html_url: `https://github.com/${fullName}`,
    },
    installation: { id: options.installationId ?? 77 },
    sender: { login: comment.sender, type: "User" },
  };
}

export function sign(body: string | Uint8Array, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface DeliveryOptions {
  event?: string;
  deliveryId?: string | null;
  signature?: string | null;
  body?: string;
}

export function deliveryInit(payload: unknown, options: DeliveryOptions = {}): RequestInit {
  const body = options.body ?? JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    "user-agent": "GitHub-Hookshot/test",
    "x-github-event": options.event ?? "pull_request",
  });
  const deliveryId = options.deliveryId === undefined ? randomUUID() : options.deliveryId;
  if (deliveryId !== null) headers.set("x-github-delivery", deliveryId);
  const signature = options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set("x-hub-signature-256", signature);
  return { method: "POST", headers, body };
}

export function deliver(
  t: HubTest,
  payload: unknown,
  options: DeliveryOptions = {},
): Promise<Response> {
  return t.fetch(WEBHOOK_PATH, deliveryInit(payload, options));
}
