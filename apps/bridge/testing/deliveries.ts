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

export function sign(body: string | Uint8Array, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface DeliveryOptions {
  event?: string;
  deliveryId?: string;
  /** Overrides the signature header; `null` omits it. */
  signature?: string | null;
}

/** A webhook delivery as GitHub posts it: the body bytes and the headers signed over them. */
export function delivery(payload: unknown, options: DeliveryOptions = {}): Request {
  const body = JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    "user-agent": "GitHub-Hookshot/test",
    "x-github-event": options.event ?? "pull_request",
    "x-github-delivery": options.deliveryId ?? randomUUID(),
  });
  const signature = options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set("x-hub-signature-256", signature);
  return new Request("https://bridge.test/api/github/webhook", { method: "POST", headers, body });
}
