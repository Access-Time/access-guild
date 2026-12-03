import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeConfig } from "./admission.ts";
import { issueSessionToken } from "./agent-credentials.ts";
import { createRepositoryAccessHandler } from "./repository-access.ts";
import { WEBHOOK_SECRET } from "./test-support/deliveries.ts";
import { type GitHubDouble, startGitHubDouble } from "./test-support/github-double.ts";

const CHANNEL = "review";
const ACCESS_KEY = "reviewer-access-key-for-tests-0123456789abcdef";
const ADMIN_SECRET = "agent-admin-secret-for-tests-0123456789abcdef";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const WEB = { id: 1001, fullName: "acme/web" };
/** Everything a review can use; admission's own permissions stay as they were. */
const REVIEW_PERMISSIONS = {
  metadata: "read",
  pull_requests: "read",
  issues: "read",
  contents: "read",
  checks: "read",
  statuses: "read",
} as const;
/** What a grant carries: reads a review uses (issues for linked requirements), never anything writable. */
const GRANTED = {
  contents: "read",
  metadata: "read",
  pull_requests: "read",
  issues: "read",
  checks: "read",
  statuses: "read",
};

interface Answer {
  token: string;
  expiresAt: string;
  permissions: Record<string, string>;
  reason: string;
}

let github: GitHubDouble;
let team: Board;
let bridge: Board;
let reviewer: Board;
let logs: Record<string, unknown>[];

beforeEach(async () => {
  logs = [];
  github = await startGitHubDouble();
  github.addPullRequest({
    owner: "acme",
    repo: "web",
    repositoryId: WEB.id,
    number: 12,
    headSha: HEAD,
    baseSha: BASE,
  });
  github.install(77, [WEB.id], REVIEW_PERMISSIONS);
  team = board({ backend: local({ memory: true }) });
  bridge = team.as("github-bridge");
  reviewer = team.as("reviewer");
});

afterEach(async () => {
  await github.close();
});

function config(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    webhookSecret: WEBHOOK_SECRET,
    appId: github.appId,
    privateKey: github.privateKey,
    allowedRepositories: ["acme/web"],
    reviewChannel: CHANNEL,
    githubApiUrl: github.url,
    reviewerAccessKey: ACCESS_KEY,
    ...overrides,
  };
}

function handler(overrides: Partial<BridgeConfig> = {}) {
  return createRepositoryAccessHandler({
    config: () => config(overrides),
    board: bridge,
    log: (entry) => logs.push(entry),
  });
}

function request(taskId: string, authorization: string | null = `Bearer ${ACCESS_KEY}`) {
  return new Request("https://bridge.test/api/github/repository-access", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization === null ? {} : { authorization }),
    },
    body: JSON.stringify({ taskId }),
  });
}

function reviewRequest(repository = WEB): ReviewRequest {
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:${repository.id}:pr:12:head:${HEAD}:automatic`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: "d-1",
      installationId: 77,
      receivedAt: "2026-11-24T10:00:00.000Z",
    },
    repository: { ...repository, url: `https://github.com/${repository.fullName}` },
    pullRequest: {
      number: 12,
      url: `https://github.com/${repository.fullName}/pull/12`,
      head: { sha: HEAD, ref: "feature", repositoryFullName: "contributor/web" },
      base: { sha: BASE, ref: "main" },
      fromFork: true,
      checkoutRef: "refs/pull/12/head",
    },
    requirements: [],
  };
}

async function reviewTask(producer = bridge, repository = WEB): Promise<string> {
  const { task } = await producer.tasks.create(CHANNEL, {
    text: formatReviewTaskText(reviewRequest(repository)),
    labels: { kind: "review", repository: repository.fullName, pr: "12", head: HEAD },
    noSync: true,
  });
  return task.id;
}

async function claimedTask(producer = bridge): Promise<string> {
  const id = await reviewTask(producer);
  await reviewer.tasks.claim(id, { lease: 300 });
  return id;
}

describe("repository access for a claimed review task", () => {
  it("grants a short-lived token scoped to the task's repository with read permissions only", async () => {
    const id = await claimedTask();
    const response = await handler()(request(id));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const grant = (await response.json()) as Answer;
    expect(grant).toMatchObject({
      repository: { id: WEB.id, fullName: "acme/web", cloneUrl: "https://github.com/acme/web.git" },
      permissions: GRANTED,
      apiUrl: github.url,
    });
    expect(github.mintedTokens).toEqual([grant.token]);
    expect(Date.parse(grant.expiresAt)).toBeGreaterThan(Date.now());
    const minted = github.calls.find((call) => call.path.endsWith("/access_tokens"));
    expect(minted?.body).toEqual({ repository_ids: [WEB.id], permissions: GRANTED });
    expect(JSON.stringify(logs)).not.toContain(grant.token);
    expect(logs.at(-1)).toMatchObject({
      event: "repository-access",
      outcome: "granted",
      taskId: id,
    });
  });

  it("grants to a paired reviewer's session token and logs the machine's name", async () => {
    const id = await claimedTask();
    const { token } = issueSessionToken(ADMIN_SECRET, {
      name: "laptop",
      role: "reviewer",
      fingerprint: "0123456789abcdef",
    });
    const paired = handler({ agentAdminSecret: ADMIN_SECRET, reviewerAccessKey: undefined });

    const response = await paired(request(id, `Bearer ${token}`));

    expect(response.status).toBe(200);
    expect(logs.at(-1)).toMatchObject({ outcome: "granted", agent: "laptop" });
    expect(JSON.stringify(logs)).not.toContain(token);
    // The legacy key is refused once it is no longer set.
    expect((await paired(request(id))).status).toBe(401);
  });

  it("asks only for the read permissions the installation accepted, and always Contents", async () => {
    github.install(77, [WEB.id], { metadata: "read", pull_requests: "write", contents: "read" });
    const id = await claimedTask();
    const response = await handler()(request(id));

    expect(response.status).toBe(200);
    expect(((await response.json()) as Answer).permissions).toEqual({
      metadata: "read",
      pull_requests: "read",
      contents: "read",
    });
  });

  it("refuses an installation without Contents read, naming the permission", async () => {
    github.install(77, [WEB.id], { metadata: "read", pull_requests: "read", issues: "read" });
    const id = await claimedTask();
    const response = await handler()(request(id));

    expect(response.status).toBe(403);
    expect(((await response.json()) as Answer).reason).toMatch(/Contents/);
    expect(github.mintedTokens).toEqual([]);
  });

  it("refuses a missing or wrong access key before touching Board or GitHub", async () => {
    const id = await claimedTask();
    for (const authorization of [null, "Bearer nope", `Basic ${ACCESS_KEY}`]) {
      const response = await handler()(request(id, authorization));
      expect(response.status).toBe(401);
    }
    expect(github.calls).toEqual([]);
  });

  it("refuses a task that is not held by a claim: ready, unknown or settled", async () => {
    const ready = await reviewTask();
    expect((await handler()(request(ready))).status).toBe(409);
    expect((await handler()(request("999999"))).status).toBe(404);

    const settled = await claimedTask();
    const claim = await reviewer.tasks.claim(settled, { lease: 300 }).catch(() => null);
    expect(claim).toBeNull();
    await bridge.tasks.cancel(settled, "superseded by head c");
    expect((await handler()(request(settled))).status).toBe(409);
    expect(github.mintedTokens).toEqual([]);
  });

  it("refuses review tasks the bridge producer did not make, and repositories no longer enabled", async () => {
    const forged = await claimedTask(team.as("someone-else"));
    expect((await handler()(request(forged))).status).toBe(403);

    const id = await claimedTask();
    const disabled = await handler({ allowedRepositories: ["acme/api"] })(request(id));
    expect(disabled.status).toBe(403);
    expect(github.mintedTokens).toEqual([]);
  });

  it("grants a repository enabled through its owner's owner/* entry, and refuses another owner's", async () => {
    const id = await claimedTask();

    const otherOwner = await handler({ allowedRepositories: ["acme-evil/*"] })(request(id));
    expect(otherOwner.status).toBe(403);
    expect(github.mintedTokens).toEqual([]);

    const granted = await handler({ allowedRepositories: ["acme/*"] })(request(id));
    expect(granted.status).toBe(200);
    expect(github.mintedTokens).toHaveLength(1);
  });

  it("answers 503 for a GitHub outage, so the reviewer retries within its budget", async () => {
    const id = await claimedTask();
    github.outage = 502;
    expect((await handler()(request(id))).status).toBe(503);
  });

  it("refuses every request while the access key is unset or too short", async () => {
    const id = await claimedTask();
    for (const reviewerAccessKey of [undefined, "short"]) {
      const response = await handler({ reviewerAccessKey })(request(id, "Bearer short"));
      expect(response.status).toBe(500);
      expect(((await response.json()) as Answer).reason).toMatch(/REVIEWER_ACCESS_KEY/);
    }
  });
});
