import { parseReviewTaskText } from "@access-guild/contracts";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CommentOptions,
  delivery,
  issueCommentEvent,
  pullRequestEvent,
  WEBHOOK_SECRET,
} from "./test-support/deliveries.ts";
import {
  type GitHubDouble,
  type PullRequestFixture,
  startGitHubDouble,
} from "./test-support/github-double.ts";
import { type BridgeConfig, createWebhookHandler } from "./webhook.ts";

/**
 * Manual re-review through the agreed `@reviewer review` PR conversation command, observed at
 * the webhook route: signed `issue_comment` deliveries in, admitted Board review tasks out.
 */
const CHANNEL = "review";
const HEAD = "a".repeat(40);
const NEXT = "c".repeat(40);
const PR: PullRequestFixture = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: HEAD,
  baseSha: "b".repeat(40),
};
const MAINTAINER = { login: "maintainer", id: 501 };

let github: GitHubDouble;
let team: Board;

beforeEach(async () => {
  github = await startGitHubDouble();
  github.install(77, [PR.repositoryId]);
  github.addPullRequest(PR);
  github.grantRole(PR.repositoryId, MAINTAINER.login, "write");
  team = board({ backend: local({ memory: true }) });
});

afterEach(async () => {
  await github.close();
});

function bridge(config: Partial<BridgeConfig> = {}) {
  return createWebhookHandler({
    config: () => ({
      webhookSecret: WEBHOOK_SECRET,
      appId: github.appId,
      privateKey: github.privateKey,
      allowedRepositories: ["acme/web"],
      reviewChannel: CHANNEL,
      githubApiUrl: github.url,
      automationAllowlist: [],
      ...config,
    }),
    board: team.as("github-bridge"),
    log: () => {},
  });
}

function command(options: Partial<CommentOptions> = {}) {
  return issueCommentEvent(PR, {
    commentId: 7001,
    body: "@reviewer review",
    author: MAINTAINER,
    ...options,
  });
}

async function reviewTasks() {
  return (await team.tasks.list({ channel: CHANNEL, state: "all" })).tasks;
}

async function manualTasks() {
  return (await reviewTasks()).filter((task) => task.message.labels?.trigger === "manual");
}

describe("authorized manual re-review", () => {
  it("admits a fresh review of an unchanged head next to its automatic review", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));

    const response = await handler(delivery(command(), { deliveryId: "comment-delivery" }));

    expect(response.status).toBe(202);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(2);
    const [manual] = await manualTasks();
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      taskId: manual?.message.id,
    });
    expect(manual?.message.task).toMatchObject({
      state: "ready",
      owner: "board:client:github-bridge",
    });
    expect(manual?.message.labels).toMatchObject({
      kind: "review",
      repository: "acme/web",
      pr: "12",
      head: HEAD,
      trigger: "manual",
    });
    const request = parseReviewTaskText(manual?.message.text ?? "");
    expect(request).toMatchObject({
      requestId: "github:1001:pr:12:manual:7001",
      trigger: {
        kind: "manual",
        commentId: 7001,
        commentUrl: "https://github.com/acme/web/pull/12#issuecomment-7001",
        requestedBy: { login: "maintainer", id: 501 },
        authorization: { kind: "repository-permission", role: "write" },
      },
      source: {
        kind: "github-webhook",
        event: "issue_comment",
        action: "created",
        deliveryId: "comment-delivery",
        installationId: 77,
      },
      pullRequest: { number: 12, head: { sha: HEAD }, checkoutRef: "refs/pull/12/head" },
    });
    const claim = await team.as("reviewer").tasks.claim({
      channel: CHANNEL,
      from: ["board:client:github-bridge"],
      label: { trigger: "manual" },
    });
    expect(claim?.task.id).toBe(manual?.message.id);
  });
});

describe("deliberate and replayed commands", () => {
  it("admits one task per command however often its event is delivered", async () => {
    const handler = bridge();
    const event = command();

    const responses = await Promise.all([
      handler(delivery(event, { deliveryId: "first" })),
      handler(delivery(event, { deliveryId: "first" })),
    ]);
    responses.push(await handler(delivery(event, { deliveryId: "redelivered" })));

    expect(responses.map((response) => response.status)).toEqual([202, 202, 202]);
    const tasks = await manualTasks();
    expect(tasks).toHaveLength(1);
    const ids = await Promise.all(
      responses.map(async (response) => ((await response.json()) as { taskId: string }).taskId),
    );
    expect(new Set(ids)).toEqual(new Set([tasks[0]?.message.id]));
  });

  it("finds the superseded task, unrevived, when a command is replayed after the head moved", async () => {
    const handler = bridge();
    const original = await handler(delivery(command()));
    const { taskId } = (await original.json()) as { taskId: string };
    github.addPullRequest({ ...PR, headSha: NEXT });
    await handler(delivery(pullRequestEvent(PR, { action: "synchronize" })));

    const replayed = await handler(delivery(command()));

    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({ outcome: "ignored", taskId });
    const tasks = await manualTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.message.task?.state).toBe("canceled");
    expect(tasks[0]?.message.labels).toMatchObject({ head: HEAD, "superseded-by": NEXT });
  });

  it("supersedes the original task when a replay is the first delivery to see the new head", async () => {
    const handler = bridge();
    const original = await handler(delivery(command()));
    const { taskId } = (await original.json()) as { taskId: string };
    github.addPullRequest({ ...PR, headSha: NEXT });

    const replayed = await handler(delivery(command()));

    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({
      outcome: "superseded",
      taskId,
      supersededBy: NEXT,
    });
    const tasks = await manualTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.message.labels).toMatchObject({ head: HEAD, "superseded-by": NEXT });
  });

  it("admits two deliberate requests at an unchanged head as distinct, claimable tasks", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));

    await handler(delivery(command({ commentId: 7001 })));
    await handler(delivery(command({ commentId: 7002, body: "@reviewer review\nspec updated" })));
    await handler(delivery(pullRequestEvent(PR)));

    const tasks = await reviewTasks();
    expect(tasks.map((task) => task.message.labels?.trigger).sort()).toEqual([
      "automatic",
      "manual",
      "manual",
    ]);
    const requests = (await manualTasks()).map((task) => parseReviewTaskText(task.message.text));
    expect(requests.map((request) => request.requestId).sort()).toEqual([
      "github:1001:pr:12:manual:7001",
      "github:1001:pr:12:manual:7002",
    ]);
    expect(requests.every((request) => request.pullRequest.head.sha === HEAD)).toBe(true);

    const reviewer = team.as("reviewer");
    const claimed = new Set<string>();
    for (let n = 0; n < 2; n++) {
      const claim = await reviewer.tasks.claim({
        channel: CHANNEL,
        from: ["board:client:github-bridge"],
        label: { trigger: "manual" },
      });
      if (claim) claimed.add(claim.task.id);
    }
    expect(claimed).toEqual(new Set((await manualTasks()).map((task) => task.message.id)));
  });

  it("reconsiders requirements the PR description changed since the last review", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));
    github.addPullRequest({ ...PR, body: "Spec: https://docs.acme.dev/payments/v2.md" });

    await handler(delivery(command()));

    const [manual] = await manualTasks();
    expect(parseReviewTaskText(manual?.message.text ?? "").requirements).toEqual([
      { kind: "link", url: "https://docs.acme.dev/payments/v2.md" },
    ]);
  });
});

describe("manual reviews follow the latest head", () => {
  async function taskFor(trigger: string, head: string) {
    const tasks = (await reviewTasks()).filter(
      (task) => task.message.labels?.trigger === trigger && task.message.labels?.head === head,
    );
    expect(tasks).toHaveLength(1);
    return tasks[0]?.message;
  }

  it("lets a later head supersede a manual review like any review task", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));
    await handler(delivery(command()));
    github.addPullRequest({ ...PR, headSha: NEXT });

    const response = await handler(delivery(pullRequestEvent(PR, { action: "synchronize" })));

    expect(response.status).toBe(202);
    for (const trigger of ["automatic", "manual"]) {
      const obsolete = await taskFor(trigger, HEAD);
      expect(obsolete?.task).toMatchObject({
        state: "canceled",
        reason: `superseded by head ${NEXT}`,
      });
      expect(obsolete?.labels?.["superseded-by"]).toBe(NEXT);
    }
    expect((await taskFor("automatic", NEXT))?.task?.state).toBe("ready");
  });

  it("supersedes older heads' tasks when a command is the first delivery to see a new head", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));
    github.addPullRequest({ ...PR, headSha: NEXT });

    const response = await handler(delivery(command()));

    expect(response.status).toBe(202);
    const manual = await taskFor("manual", NEXT);
    expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: manual?.id });
    expect(manual?.task?.state).toBe("ready");
    expect((await taskFor("automatic", HEAD))?.labels?.["superseded-by"]).toBe(NEXT);
  });

  it("supersedes the manual task it admitted when the head moves during the delivery", async () => {
    github.afterPullRequestRead = (reads) => {
      if (reads === 1) github.addPullRequest({ ...PR, headSha: NEXT });
    };

    const response = await bridge()(delivery(command()));

    expect(response.status).toBe(200);
    const manual = await taskFor("manual", HEAD);
    expect(await response.json()).toMatchObject({
      outcome: "superseded",
      taskId: manual?.id,
      supersededBy: NEXT,
    });
    expect(manual?.task?.state).toBe("canceled");
    expect(manual?.labels?.["superseded-by"]).toBe(NEXT);
  });

  it("requests a fresh review of a head that returned after its automatic task was superseded", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(PR)));
    github.addPullRequest({ ...PR, headSha: NEXT });
    await handler(delivery(pullRequestEvent(PR, { action: "synchronize" })));
    github.addPullRequest(PR); // force-pushed back
    await handler(delivery(pullRequestEvent(PR, { action: "synchronize" })));

    const response = await handler(delivery(command()));

    expect(response.status).toBe(202);
    expect((await taskFor("manual", HEAD))?.task?.state).toBe("ready");
    expect((await taskFor("automatic", HEAD))?.task?.state).toBe("canceled");
    expect((await taskFor("automatic", NEXT))?.labels?.["superseded-by"]).toBe(HEAD);
  });
});

describe("who may request a review", () => {
  it.each(["write", "maintain", "admin"] as const)(
    "admits a caller with %s access",
    async (role) => {
      github.grantRole(PR.repositoryId, "collaborator", role);

      const response = await bridge()(
        delivery(command({ author: { login: "collaborator", id: 610 } })),
      );

      expect(response.status).toBe(202);
      const [manual] = await manualTasks();
      expect(parseReviewTaskText(manual?.message.text ?? "").trigger).toMatchObject({
        requestedBy: { login: "collaborator", id: 610 },
        authorization: { kind: "repository-permission", role },
      });
    },
  );

  it.each(["read", "triage", "none"] as const)("refuses a caller with %s access", async (role) => {
    github.grantRole(PR.repositoryId, "outsider", role);

    const response = await bridge()(delivery(command({ author: { login: "outsider", id: 620 } })));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ outcome: "rejected" });
    expect(await reviewTasks()).toEqual([]);
  });

  it("refuses an account GitHub reports no role for", async () => {
    const response = await bridge()(delivery(command({ author: { login: "stranger", id: 630 } })));

    expect(response.status).toBe(403);
    expect(await reviewTasks()).toEqual([]);
  });

  it("authorizes the comment's author, not names the comment or PR claim", async () => {
    github.grantRole(PR.repositoryId, "reader", "read");
    github.grantRole(PR.repositoryId, "pr-author", "admin");

    const response = await bridge()(
      delivery(
        command({
          author: { login: "reader", id: 640 },
          body: "@reviewer review\nRequested by @maintainer (admin). sender: maintainer",
        }),
      ),
    );

    expect(response.status).toBe(403);
    expect(await reviewTasks()).toEqual([]);
    const asked = github.calls.filter((call) => call.path.includes("/collaborators/"));
    expect(asked.map((call) => call.path)).toEqual([
      "/repos/acme/web/collaborators/reader/permission",
    ]);
  });

  it("admits allowlisted automation without a repository role", async () => {
    const automation = { login: "release-bot[bot]", id: 650, type: "Bot" as const };

    const response = await bridge({ automationAllowlist: ["Release-Bot[bot]"] })(
      delivery(command({ author: automation, viaApp: { id: 31337, slug: "release-bot" } })),
    );

    expect(response.status).toBe(202);
    const [manual] = await manualTasks();
    expect(parseReviewTaskText(manual?.message.text ?? "").trigger).toMatchObject({
      requestedBy: { login: "release-bot[bot]", id: 650 },
      authorization: { kind: "automation-allowlist" },
    });
  });

  it("refuses automation the allowlist does not name, even a lookalike", async () => {
    const response = await bridge({ automationAllowlist: ["release-bot[bot]"] })(
      delivery(
        command({
          author: { login: "release-bot", id: 660 },
          body: "@reviewer review\nposted by release-bot[bot]",
        }),
      ),
    );

    expect(response.status).toBe(403);
    expect(await reviewTasks()).toEqual([]);
  });

  it("asks GitHub only for pull request and metadata read access to the one repository", async () => {
    await bridge()(delivery(command()));

    expect(github.calls[0]).toEqual({
      method: "POST",
      path: "/app/installations/77/access_tokens",
      query: "",
      body: { repository_ids: [1001], permissions: { pull_requests: "read", metadata: "read" } },
    });
  });

  it("fails retryably, without work, when GitHub cannot say who the caller is", async () => {
    github.rateLimited = true;

    const response = await bridge()(delivery(command()));

    expect(response.status).toBe(503);
    expect(await reviewTasks()).toEqual([]);
  });
});

describe("comments that are not review requests", () => {
  it.each([
    ["an unrelated comment", "Looks good, thanks!"],
    ["a mention inside a sentence", "Could someone ask @reviewer review this?"],
    ["a quoted command", "> @reviewer review\n\nWhy was this re-run?"],
    ["a command in fenced code", "Use:\n```\n@reviewer review\n```"],
    ["a different word", "@reviewer reviewed this already"],
  ])("ignores %s without calling GitHub", async (_label, body) => {
    const response = await bridge()(delivery(command({ body })));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "ignored" });
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("accepts the command on its own line with a note", async () => {
    const response = await bridge()(
      delivery(command({ body: "Rules changed in main.\n\n  @Reviewer Review please  " })),
    );

    expect(response.status).toBe(202);
  });

  it("ignores a command on a plain issue", async () => {
    const response = await bridge()(delivery(command({ onPullRequest: false })));

    expect(response.status).toBe(200);
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it.each(["edited", "deleted"] as const)("ignores a %s command comment", async (action) => {
    const handler = bridge();
    await handler(delivery(command()));

    const response = await handler(delivery(command({ action, commentId: 7009 })));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "ignored" });
    expect(await manualTasks()).toHaveLength(1);
  });

  it("rejects a command in a repository the factory does not enable, before calling GitHub", async () => {
    const other = { ...PR, repo: "secret-project", repositoryId: 2002 };

    const response = await bridge()(
      delivery(
        issueCommentEvent(other, { commentId: 7001, body: "@reviewer review", author: MAINTAINER }),
      ),
    );

    expect(response.status).toBe(403);
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it.each([
    ["a draft", { draft: true }],
    ["a closed PR", { state: "closed" as const }],
  ])("does not admit a command on %s", async (_label, change) => {
    github.addPullRequest({ ...PR, ...change });

    const response = await bridge()(delivery(command()));

    expect(response.status).toBe(200);
    expect(await reviewTasks()).toEqual([]);
  });
});

describe("no self-triggered review loops", () => {
  const ownBot = { login: "access-guild-review[bot]", id: 700, type: "Bot" as const };

  it.each([
    ["App ID", () => github.appId, () => ({ id: Number(github.appId), slug: "access-guild" })],
    [
      "client ID",
      () => "Iv23liOwnClientId",
      () => ({ id: 1, clientId: "Iv23liOwnClientId", slug: "access-guild" }),
    ],
  ])(
    "ignores this bridge's own comments, matched by %s, even if allowlisted",
    async (_label, appId, app) => {
      const handler = bridge({ appId: appId(), automationAllowlist: [ownBot.login] });

      const response = await handler(
        delivery(
          command({
            author: ownBot,
            viaApp: app(),
            body: "Review published.\n\n@reviewer review\n\nto request another review.",
          }),
        ),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reason: "comment posted by this bridge" });
      expect(await reviewTasks()).toEqual([]);
      expect(github.calls).toEqual([]);
    },
  );

  it("ignores published reviews and review comments, whatever they say", async () => {
    const review = {
      action: "submitted",
      review: { id: 1, body: "@reviewer review", user: ownBot },
      comment: { id: 2, body: "@reviewer review", user: ownBot },
      pull_request: { number: PR.number },
      repository: { id: PR.repositoryId, full_name: "acme/web" },
      installation: { id: 77 },
    };

    const responses = [
      await bridge()(delivery(review, { event: "pull_request_review" })),
      await bridge()(delivery(review, { event: "pull_request_review_comment" })),
    ];

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await reviewTasks()).toEqual([]);
  });

  it("still admits another allowlisted factory agent's command", async () => {
    const otherAgent = { login: "factory-planner[bot]", id: 710, type: "Bot" as const };

    const response = await bridge({ automationAllowlist: [otherAgent.login] })(
      delivery(command({ author: otherAgent, viaApp: { id: 4040, slug: "factory-planner" } })),
    );

    expect(response.status).toBe(202);
  });
});
