"use node";

import { v } from "convex/values";
import {
  type Admission,
  type AdmissionContext,
  admitPullRequest as admit,
} from "../src/github/admission.ts";
import { gitHubApp } from "../src/github/github-client.ts";
import { type GitHubConfig, gitHubConfig, HubConfigError } from "../src/github/github-config.ts";
import { dismissObsoleteApprovals as dismiss } from "../src/github/obsolete-approvals.ts";
import { admitTaskCommand as admitCommand } from "../src/github/task-command.ts";
import { taskKind } from "../src/schema/board.ts";
import { gitHubPullRequest } from "../src/schema/github.ts";
import { internal } from "./_generated/api.js";
import { type ActionCtx, internalAction } from "./_generated/server.js";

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

const intakeFields = {
  number: v.number(),
  repository: gitHubPullRequest.fields.repository,
  installationId: v.number(),
  webhook: gitHubPullRequest.fields.webhook,
};

async function admitWith(
  ctx: ActionCtx,
  deadlineAt: number,
  run: (context: AdmissionContext) => Promise<Admission>,
): Promise<Admission> {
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
  return run({
    config,
    github,
    deadline,
    board: {
      admit: (kind, request) => ctx.runMutation(internal.admission.admitTask, { kind, request }),
      admitManualTask: (kind, request) =>
        ctx.runMutation(internal.admission.admitManualTask, { kind, request }),
      otherVersions: (kind, of) =>
        ctx.runQuery(internal.admission.otherVersionTasks, { kind, ...of }),
      supersede: async (kind, tasks, head, scope) => {
        const superseded = await ctx.runMutation(internal.admission.supersedeTasks, {
          kind,
          tasks,
          version: head,
        });
        if (kind === "review" && superseded.length > 0) {
          await ctx.scheduler.runAfter(0, internal.github.dismissObsoleteApprovals, {
            scope,
            head,
          });
        }
        return superseded;
      },
    },
  });
}

export const admitPullRequest = internalAction({
  args: { intake: v.object(intakeFields), deadlineAt: v.number() },
  returns: admission,
  handler: (ctx, { intake, deadlineAt }): Promise<Admission> =>
    admitWith(ctx, deadlineAt, (context) => admit(intake, context)),
});

export const admitTaskCommand = internalAction({
  args: {
    intake: v.object({
      ...intakeFields,
      kind: taskKind,
      command: v.object({ commentId: v.number(), sender: v.string() }),
    }),
    deadlineAt: v.number(),
  },
  returns: admission,
  handler: (ctx, { intake, deadlineAt }): Promise<Admission> =>
    admitWith(ctx, deadlineAt, (context) => admitCommand(intake, context)),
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
