"use node";

import { v } from "convex/values";
import { type Admission, admitPullRequest as admit } from "../src/github/admission.ts";
import { appJwtSigner } from "../src/github/app-jwt.ts";
import { GitHubApp } from "../src/github/github-app.ts";
import { type GitHubConfig, gitHubConfig, HubConfigError } from "../src/github/github-config.ts";
import { dismissObsoleteApprovals as dismiss } from "../src/github/obsolete-approvals.ts";
import { internal } from "./_generated/api.js";
import { internalAction } from "./_generated/server.js";
import { reviewRequest } from "./schema.ts";

const admission = v.object({
  status: v.number(),
  outcome: v.union(
    v.literal("admitted"),
    v.literal("superseded"),
    v.literal("ignored"),
    v.literal("rejected"),
    v.literal("failed"),
  ),
  details: v.record(v.string(), v.any()),
});

function gitHubApp(config: GitHubConfig, signal: AbortSignal): GitHubApp {
  return new GitHubApp({
    apiUrl: config.apiUrl,
    appJwt: appJwtSigner(config.appId, config.privateKey),
    signal,
    fetch: (input, init) => fetch(input, init),
  });
}

export const admitPullRequest = internalAction({
  args: {
    intake: v.object({
      number: v.number(),
      repository: reviewRequest.fields.repository,
      installationId: v.number(),
      source: reviewRequest.fields.source,
    }),
    deadlineAt: v.number(),
  },
  returns: admission,
  handler: async (ctx, { intake, deadlineAt }): Promise<Admission> => {
    let config: GitHubConfig;
    try {
      config = gitHubConfig(process.env);
    } catch (error) {
      if (!(error instanceof HubConfigError)) throw error;
      return {
        status: 500,
        outcome: "failed",
        details: { reason: `hub misconfigured: ${error.message}` },
      };
    }
    const deadline = AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
    const github = gitHubApp(config, deadline);
    return admit(intake, {
      config,
      github,
      deadline,
      board: {
        admit: (kind, request) => ctx.runMutation(internal.admission.admitTask, { kind, request }),
        otherHeads: (kind, of) => ctx.runQuery(internal.admission.otherHeadTasks, { kind, ...of }),
        supersede: (kind, tasks, head, scope) =>
          ctx.runMutation(internal.admission.supersedeTasks, { kind, tasks, head, scope }),
      },
    });
  },
});

const DISMISSAL_DEADLINE_MS = 30_000;

export const dismissObsoleteApprovals = internalAction({
  args: {
    scope: v.object({
      installationId: v.number(),
      repositoryId: v.number(),
      repository: v.string(),
      pr: v.number(),
    }),
    head: v.string(),
  },
  returns: v.null(),
  handler: async (_ctx, { scope, head }) => {
    const pullRequest = `${scope.repository}#${scope.pr}`;
    try {
      const github = gitHubApp(
        gitHubConfig(process.env),
        AbortSignal.timeout(DISMISSAL_DEADLINE_MS),
      );
      const dismissed = await dismiss(github, scope, head);
      console.info(JSON.stringify({ approvalsDismissed: dismissed, pullRequest, head }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      console.warn(JSON.stringify({ approvalDismissal: `failed: ${reason}`, pullRequest, head }));
    }
    return null;
  },
});
