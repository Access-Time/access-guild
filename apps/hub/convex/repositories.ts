"use node";

import { v } from "convex/values";
import { refuse } from "../src/board/refusal.ts";
import { gitHubApp } from "../src/github/github-client.ts";
import { type GitHubConfig, gitHubConfig, HubConfigError } from "../src/github/github-config.ts";
import {
  grantRepositoryAccess,
  REPOSITORY_ACCESS_DEADLINE_MS,
  type RepositoryGrant,
} from "../src/github/repository-access.ts";
import { internal } from "./_generated/api.js";
import { action } from "./_generated/server.js";

export const repositoryAccess = action({
  args: { machineKey: v.string(), taskId: v.id("tasks"), epoch: v.number() },
  returns: v.object({
    token: v.string(),
    expiresAt: v.string(),
    repository: v.object({ id: v.number(), fullName: v.string(), cloneUrl: v.string() }),
    permissions: v.record(v.string(), v.literal("read")),
    apiUrl: v.string(),
  }),
  handler: async (ctx, args): Promise<RepositoryGrant> => {
    const { subject, ...holder } = await ctx.runQuery(internal.board.heldSubject, args);
    let config: GitHubConfig;
    try {
      config = gitHubConfig(process.env);
    } catch (error) {
      if (error instanceof HubConfigError) refuse("hub-misconfigured", error.message);
      throw error;
    }
    return grantRepositoryAccess(
      { ...holder, repository: subject.repository, taskId: args.taskId },
      {
        config,
        github: gitHubApp(config, AbortSignal.timeout(REPOSITORY_ACCESS_DEADLINE_MS)),
        log: (entry) => console.info(JSON.stringify(entry)),
      },
    );
  },
});
