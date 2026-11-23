import type { ReviewTrigger } from "@access-guild/contracts";
import { z } from "zod";
import type { GitHubApp } from "./github-app.ts";

/**
 * The agreed command: a line of a new PR conversation comment that starts with
 * `@reviewer review`, optionally followed by a note. Lines in fenced code, quoted replies and
 * mentions elsewhere in a sentence are not commands.
 */
const COMMAND = /^@reviewer\s+review(?:\s|$)/i;

export function hasReviewCommand(body: string): boolean {
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) fenced = !fenced;
    else if (!fenced && COMMAND.test(trimmed)) return true;
  }
  return false;
}

/** Fields of an `issue_comment` delivery the bridge reads. */
export const commentDelivery = z.object({
  action: z.string(),
  issue: z.object({
    number: z.number().int().positive(),
    /** Present only when the issue is a pull request. */
    pull_request: z.object({}).loose().nullish(),
  }),
  comment: z.object({
    id: z.number().int().positive(),
    html_url: z.string(),
    body: z.string().nullable(),
    user: z.object({ login: z.string().min(1), id: z.number().int().positive() }),
    performed_via_github_app: z
      .object({ id: z.number().int(), client_id: z.string().nullish() })
      .nullish(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string(),
    html_url: z.string(),
  }),
  installation: z.object({ id: z.number().int().positive() }),
});

export type CommentDelivery = z.infer<typeof commentDelivery>;

/** Whether the comment was posted through this bridge's own GitHub App (by ID or client ID). */
export function postedByThisApp(comment: CommentDelivery["comment"], appId: string): boolean {
  const app = comment.performed_via_github_app;
  return app != null && (String(app.id) === appId || app.client_id === appId);
}

/** Permissions a manual request's installation token needs: PR state and the caller's role. */
export const MANUAL_TOKEN_PERMISSIONS = { pull_requests: "read", metadata: "read" } as const;

/** Legacy base permissions that may request a review: write or higher (maintain reads as write). */
const AUTHORIZED_PERMISSIONS = new Set(["admin", "write"]);

type ManualTrigger = Extract<ReviewTrigger, { kind: "manual" }>;

/**
 * The manual trigger for a command comment, or null when its author may not request a review.
 * Authority comes from the trusted automation allowlist or GitHub's current answer for the
 * comment's author (as GitHub signed it into the delivery); never from the comment's text or the
 * PR's author.
 */
export async function manualTrigger(
  github: GitHubApp,
  token: string,
  repositoryFullName: string,
  comment: CommentDelivery["comment"],
  automationAllowlist: readonly string[],
): Promise<ManualTrigger | null> {
  const { login, id } = comment.user;
  let authorization: ManualTrigger["authorization"];
  if (automationAllowlist.some((allowed) => allowed.toLowerCase() === login.toLowerCase())) {
    authorization = { kind: "automation-allowlist" };
  } else {
    const { permission, role } = await github.repositoryRole(token, repositoryFullName, login);
    if (!AUTHORIZED_PERMISSIONS.has(permission)) return null;
    authorization = { kind: "repository-permission", role };
  }
  return {
    kind: "manual",
    commentId: comment.id,
    commentUrl: comment.html_url,
    requestedBy: { login, id },
    authorization,
  };
}
