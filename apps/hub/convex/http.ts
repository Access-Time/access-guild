import { httpRouter } from "convex/server";
import { gitHubConfig } from "../src/github/github-config.ts";
import { createWebhookHandler } from "../src/github/webhook.ts";
import { internal } from "./_generated/api.js";
import { httpAction } from "./_generated/server.js";

const http = httpRouter();

http.route({
  path: "/github/webhook",
  method: "POST",
  handler: httpAction((ctx, request) =>
    createWebhookHandler({
      config: () => gitHubConfig(process.env),
      admit: (intake, deadlineAt) =>
        ctx.runAction(internal.github.admitPullRequest, { intake, deadlineAt }),
      admitTaskCommand: (intake, deadlineAt) =>
        ctx.runAction(internal.github.admitTaskCommand, { intake, deadlineAt }),
    })(request),
  ),
});

export default http;
