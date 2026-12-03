import { generateKeyPairSync, sign as signWith } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewTaskText } from "@access-guild/contracts";
import { agentKeyFingerprint, sessionChallenge } from "@access-guild/contracts/agent-pairing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publicationRecords } from "./publication-record.ts";
import { pullRequestEvent, sign } from "./test-support/deliveries.ts";
import {
  AGENT_ADMIN_SECRET,
  BRIDGE_PRINCIPAL,
  CRON_SECRET,
  REVIEWER_ACCESS_KEY,
  REVIEWER_ACTOR,
  type Rehearsal,
  reviewerCompletes,
  startRehearsal,
} from "./test-support/rehearsal.ts";

const HEAD = "d".repeat(40);
const PR = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 7,
  headSha: HEAD,
  baseSha: "e".repeat(40),
};

let rehearsal: Rehearsal;

interface Grant {
  token: string;
  permissions: Record<string, string>;
}

beforeAll(async () => {
  rehearsal = await startRehearsal();
  rehearsal.github.install(77, [PR.repositoryId]);
  rehearsal.github.addPullRequest(PR);
}, 30_000);

afterAll(() => rehearsal.close());

function post(body: string, headers: Record<string, string>) {
  return fetch(rehearsal.webhookUrl, {
    method: "POST",
    headers: { "x-github-event": "pull_request", "x-github-delivery": "deploy-1", ...headers },
    body,
  });
}

describe("built bridge function", () => {
  it("is a Node.js 24 function that receives raw request bodies", () => {
    const config = readFileSync(join(rehearsal.functionDir, ".vc-config.json"), "utf8");
    expect(JSON.parse(config)).toEqual({
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      maxDuration: 15,
    });
  });

  it("rejects a tampered delivery over HTTP", async () => {
    const body = JSON.stringify(pullRequestEvent(PR));
    const response = await post(body.replace('"number":7', '"number":8'), {
      "x-hub-signature-256": sign(body),
    });

    expect(response.status).toBe(401);
  });

  it("admits a signed delivery as a task from the bridge project's producer profile", async () => {
    const body = JSON.stringify(pullRequestEvent(PR), null, 1);
    const response = await post(body, { "x-hub-signature-256": sign(body) });

    expect(response.status).toBe(202);
    const { tasks } = await rehearsal.team.tasks.list({ channel: "review", state: "all" });
    expect(tasks).toHaveLength(1);
    // Owner is the authenticated principal reviewers trust; the profile only attributes it.
    expect(tasks[0]?.message.task).toMatchObject({
      owner: BRIDGE_PRINCIPAL,
      by: `${BRIDGE_PRINCIPAL}+github-bridge`,
      state: "ready",
    });
    expect(parseReviewTaskText(tasks[0]?.message.text ?? "").pullRequest.head.sha).toBe(HEAD);
  }, 15_000);

  it("supersedes the producer's own task for an older head over HTTP", async () => {
    const pr = { ...PR, number: 8 };
    const deliver = async (action: string) => {
      const body = JSON.stringify(pullRequestEvent(pr, { action }));
      return post(body, {
        "x-hub-signature-256": sign(body),
        "x-github-delivery": `supersede-${action.replaceAll("_", "-")}`,
      });
    };
    const tasksOfPr = async () =>
      (
        await rehearsal.team.tasks.list({ channel: "review", state: "all", label: { pr: "8" } })
      ).tasks.map((task) => task.message);
    rehearsal.github.addPullRequest(pr);
    expect((await deliver("opened")).status).toBe(202);

    // Commits land while the PR is a draft: no new task, and the old head is obsolete.
    rehearsal.github.addPullRequest({ ...pr, headSha: "f".repeat(40), draft: true });
    expect((await deliver("synchronize")).status).toBe(200);
    const [obsolete] = await tasksOfPr();
    expect(obsolete?.task).toMatchObject({
      state: "canceled",
      by: `${BRIDGE_PRINCIPAL}+github-bridge`,
    });
    expect(obsolete?.labels?.["superseded-by"]).toBe("f".repeat(40));

    rehearsal.github.addPullRequest({ ...pr, headSha: "f".repeat(40) });
    expect((await deliver("ready_for_review")).status).toBe(202);
    expect((await tasksOfPr()).map((task) => task.task?.state)).toEqual(["canceled", "ready"]);
  }, 15_000);

  it("registers reconciliation and publication recovery every five minutes on the production deployment", () => {
    const config = JSON.parse(readFileSync(join(rehearsal.outputDir, "config.json"), "utf8"));

    expect(config).toMatchObject({
      version: 3,
      crons: [
        { path: "/api/github/reconcile", schedule: "*/5 * * * *" },
        { path: "/api/github/publication-recovery", schedule: "*/5 * * * *" },
      ],
    });
    const fn = readFileSync(
      join(rehearsal.publicationRecoveryFunctionDir, ".vc-config.json"),
      "utf8",
    );
    expect(JSON.parse(fn)).toMatchObject({ runtime: "nodejs24.x", maxDuration: 300 });
  });

  it("builds reconciliation as its own Node.js 24 function with room for a bounded run", () => {
    const config = readFileSync(join(rehearsal.reconcileFunctionDir, ".vc-config.json"), "utf8");

    expect(JSON.parse(config)).toEqual({
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      maxDuration: 60,
    });
  });

  it("refuses a reconciliation run without the project's CRON_SECRET over HTTP", async () => {
    const response = await fetch(rehearsal.reconcileUrl, {
      headers: { "user-agent": "vercel-cron/1.0", authorization: "Bearer guessed-secret-value" },
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ outcome: "rejected" });
  });

  it("recovers a PR whose delivery never arrived when the schedule invokes it", async () => {
    const missed = { ...PR, number: 30, headSha: "3".repeat(40) };
    rehearsal.github.addPullRequest(missed);

    const response = await fetch(rehearsal.reconcileUrl, {
      headers: {
        "user-agent": "vercel-cron/1.0",
        "x-vercel-cron-schedule": "*/5 * * * *",
        authorization: `Bearer ${CRON_SECRET}`,
      },
    });

    expect(response.status).toBe(200);
    const { tasks } = await rehearsal.team.tasks.list({
      channel: "review",
      state: "all",
      label: { pr: "30" },
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.message.task?.owner).toBe(BRIDGE_PRINCIPAL);
    expect(parseReviewTaskText(tasks[0]?.message.text ?? "").source).toMatchObject({
      kind: "github-reconciliation",
      run: "scheduled",
    });
  }, 15_000);

  it("reports missing configuration by name", async () => {
    const appId = process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_ID;
    const body = JSON.stringify(pullRequestEvent(PR));
    const response = await post(body, { "x-hub-signature-256": sign(body) });
    process.env.GITHUB_APP_ID = appId;

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      reason: "bridge misconfigured: GITHUB_APP_ID is not set",
    });
  });

  it("builds repository access as its own function that grants only for a claimed review task", async () => {
    const config = readFileSync(
      join(rehearsal.repositoryAccessFunctionDir, ".vc-config.json"),
      "utf8",
    );
    expect(JSON.parse(config)).toMatchObject({ runtime: "nodejs24.x", maxDuration: 15 });

    rehearsal.github.install(77, [PR.repositoryId], {
      metadata: "read",
      pull_requests: "read",
      contents: "read",
    });
    const fixture = { ...PR, number: 31, headSha: "4".repeat(40) };
    rehearsal.github.addPullRequest(fixture);
    const opened = JSON.stringify(pullRequestEvent(fixture));
    const admitted = await post(opened, {
      "x-hub-signature-256": sign(opened),
      "x-github-delivery": "deploy-access-1",
    });
    const { taskId } = (await admitted.json()) as { taskId: string };
    const ask = (authorization: string) =>
      fetch(rehearsal.repositoryAccessUrl, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ taskId }),
      });

    expect((await ask("Bearer guessed-reviewer-key-0123456789abcdef")).status).toBe(401);
    expect((await ask(`Bearer ${REVIEWER_ACCESS_KEY}`)).status).toBe(409);

    await rehearsal.team.tasks.claim(taskId, { lease: 300 });
    const granted = await ask(`Bearer ${REVIEWER_ACCESS_KEY}`);
    expect(granted.status).toBe(200);
    expect(granted.headers.get("cache-control")).toBe("no-store");
    const grant = (await granted.json()) as Grant;
    expect(grant.permissions).toEqual({
      contents: "read",
      metadata: "read",
      pull_requests: "read",
    });
    expect(rehearsal.github.mintedTokens).toContain(grant.token);
  });

  it("sends Board's wake-up and registration paths to its own Node.js 24 function", () => {
    const config = JSON.parse(readFileSync(join(rehearsal.outputDir, "config.json"), "utf8"));
    expect(config.routes).toContainEqual({ src: "^/api/board/(.*)$", dest: "/api/board" });
    const fn = readFileSync(join(rehearsal.boardFunctionDir, ".vc-config.json"), "utf8");
    expect(JSON.parse(fn)).toMatchObject({
      runtime: "nodejs24.x",
      shouldAddHelpers: false,
      maxDuration: 60,
    });
  });

  // Runs before any request reaches the Board function, so no watcher follows the board yet:
  // the completion's wake-up is missed, as while the bridge was down.
  it("publishes a completion whose wake-up was missed when the schedule invokes the built recovery function", async () => {
    const fixture = {
      ...PR,
      number: 41,
      headSha: "6".repeat(40),
      files: [{ filename: "src/app.ts", patch: "@@ -1,1 +1,2 @@\n line\n+added" }],
    };
    const taskId = await reviewerCompleted(fixture, "deploy-recover-1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(rehearsal.github.reviews("acme/web", fixture.number)).toEqual([]);

    const response = await fetch(rehearsal.publicationRecoveryUrl, {
      headers: {
        "user-agent": "vercel-cron/1.0",
        "x-vercel-cron-schedule": "*/5 * * * *",
        authorization: `Bearer ${CRON_SECRET}`,
      },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: "scheduled",
      tasks: [{ taskId, outcome: "published" }],
    });
    const reviews = rehearsal.github.reviews("acme/web", fixture.number);
    expect(reviews).toHaveLength(1);
    const { replies, message } = await rehearsal.team.thread(taskId, { limit: 100 });
    expect(publicationRecords(replies).at(-1)).toMatchObject({
      status: "published",
      delivery: { by: "scheduled" },
      review: { id: reviews[0]?.id },
    });
    expect(replies.at(-1)?.by.actor).toBe(`${BRIDGE_PRINCIPAL}+github-publisher`);
    expect(message.task?.state).toBe("completed");

    const refused = await fetch(rehearsal.publicationRecoveryUrl, {
      headers: { "user-agent": "vercel-cron/1.0", authorization: "Bearer guessed-secret-value" },
    });
    expect(refused.status).toBe(401);
  }, 20_000);

  it("publishes nothing for a forged wake-up or an unauthenticated recovery run of the built functions", async () => {
    const fixture = { ...PR, number: 42, headSha: "8".repeat(40) };
    rehearsal.github.addPullRequest(fixture);
    rehearsal.github.install(77, [PR.repositoryId], { metadata: "read", pull_requests: "write" });
    const opened = JSON.stringify(pullRequestEvent(fixture));
    const admitted = await post(opened, {
      "x-hub-signature-256": sign(opened),
      "x-github-delivery": "deploy-forged-1",
    });
    const { taskId } = (await admitted.json()) as { taskId: string };
    // The reviewer holds the task but has not completed it.
    await rehearsal.reviewer.tasks.claim(taskId, { lease: 300 });

    // Anyone can reach the Board route; the wake-up claims the task completed with a result.
    const forged = await fetch(`${rehearsal.boardRouteUrl}/wake`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-board-watchers": "forged" },
      body: JSON.stringify({
        events: [
          {
            type: "task.completed",
            payload: {
              id: taskId,
              epoch: 1,
              result: '{"schema":"access-guild.review-result/v1"}',
              by: { actor: REVIEWER_ACTOR },
            },
          },
        ],
      }),
    });
    const unauthenticated = await fetch(rehearsal.publicationRecoveryUrl, {
      method: "POST",
      headers: { "user-agent": "vercel-cron/1.0" },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(forged.status).toBeLessThan(500);
    expect(unauthenticated.status).toBe(401);
    expect(rehearsal.github.reviews("acme/web", fixture.number)).toEqual([]);
    const { replies, message } = await rehearsal.team.thread(taskId, { limit: 100 });
    expect(publicationRecords(replies)).toEqual([]);
    expect(message.labels.publication).toBeUndefined();
    expect(message.task?.state).toBe("claimed");
  }, 20_000);

  it("publishes a review task the reviewer completed, through the built Board function's watcher", async () => {
    const fixture = {
      ...PR,
      number: 40,
      headSha: "5".repeat(40),
      files: [{ filename: "src/app.ts", patch: "@@ -1,1 +1,2 @@\n line\n+added" }],
    };
    // The watcher follows the board from the function's first use, as a tail with BOARD_URL.
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const taskId = await reviewerCompleted(fixture, "deploy-publish-1");

    let records: ReturnType<typeof publicationRecords> = [];
    for (let waited = 0; waited < 100 && !records.some((r) => r.status === "published"); waited++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      records = publicationRecords((await rehearsal.team.thread(taskId, { limit: 100 })).replies);
    }
    const reviews = rehearsal.github.reviews("acme/web", fixture.number);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.comments).toMatchObject([{ path: "src/app.ts", line: 2 }]);
    const published = records.find((record) => record.status === "published");
    expect(published?.review?.id).toBe(reviews[0]?.id);
    expect(published?.delivery?.by).toBe("watcher");
    const { replies } = await rehearsal.team.thread(taskId, { limit: 100 });
    expect(replies.at(-1)?.by.actor).toBe(`${BRIDGE_PRINCIPAL}+github-publisher`);
  }, 20_000);

  it("builds the Board gateway as its own function with room for a capped claim-and-wait", () => {
    const config = readFileSync(join(rehearsal.boardGatewayFunctionDir, ".vc-config.json"), "utf8");
    const output = JSON.parse(readFileSync(join(rehearsal.outputDir, "config.json"), "utf8"));

    expect(JSON.parse(config)).toEqual({
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      maxDuration: 30,
    });
    // Every Board path under the prefix reaches the one function, apart from the Board function's.
    expect(output.routes).toEqual([
      { handle: "filesystem" },
      { src: "^/api/board-gateway/(.*)$", dest: "/api/board-gateway?board-path=$1" },
      { src: "^/api/agents/(.*)$", dest: "/api/agents?agents-path=$1" },
      { src: "^/api/board/(.*)$", dest: "/api/board" },
    ]);
  });

  it("pairs a machine through the built agents function, whose session token the built gateway accepts", async () => {
    const config = readFileSync(join(rehearsal.agentsFunctionDir, ".vc-config.json"), "utf8");
    expect(JSON.parse(config)).toMatchObject({ runtime: "nodejs24.x", maxDuration: 15 });
    // As the deployment's rewrite delivers each path below /api/agents.
    const agents = (path: string, body: unknown, authorization?: string) =>
      fetch(`${rehearsal.agentsUrl}?agents-path=${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(body),
      });
    const { code } = (await (
      await agents(
        "pairing-codes",
        { name: "rehearsal", roles: ["reviewer"] },
        `Bearer ${AGENT_ADMIN_SECRET}`,
      )
    ).json()) as { code: string };
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "jwk" }).x as string;
    expect((await agents("pair", { code, name: "rehearsal", publicKey: raw })).status).toBe(201);
    const challenge = {
      fingerprint: agentKeyFingerprint(raw),
      role: "reviewer" as const,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: "rehearsal-nonce-0123456789",
    };
    const session = await agents("session", {
      ...challenge,
      signature: signWith(null, Buffer.from(sessionChallenge(challenge)), privateKey).toString(
        "base64url",
      ),
    });
    expect(session.status).toBe(200);
    const { token } = (await session.json()) as { token: string };

    const me = await fetch(`${rehearsal.boardGatewayUrl}/me`, {
      headers: { authorization: `Bearer ${token}` },
    });

    expect(me.status).toBe(200);
    expect(((await me.json()) as { actor: string }).actor).toBe(REVIEWER_ACTOR);
  });

  it("claims and completes an admitted review task through the built Board gateway as the reviewer", async () => {
    const fixture = { ...PR, number: 32, headSha: "5".repeat(40) };
    rehearsal.github.addPullRequest(fixture);
    const opened = JSON.stringify(pullRequestEvent(fixture));
    const admitted = await post(opened, {
      "x-hub-signature-256": sign(opened),
      "x-github-delivery": "deploy-gateway-1",
    });
    expect(admitted.status).toBe(202);
    const gateway = (path: string, body?: unknown, key = REVIEWER_ACCESS_KEY) =>
      fetch(`${rehearsal.boardGatewayUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    expect((await gateway("/me", undefined, "guessed-reviewer-key-0123456789abcdef")).status).toBe(
      401,
    );
    expect((await gateway("/tasks", { channel: "review", text: "forged" })).status).toBe(403);

    const claimed = await gateway("/tasks/claim", { wait: 0 });
    expect(claimed.status).toBe(200);
    const { task, claim } = (await claimed.json()) as {
      task: { id: string; task: { by: string; claim: { actor: string } } };
      claim: { epoch: number; token: string };
    };
    // The oldest ready review task the bridge admitted, this one or one an earlier test left.
    expect(task.task.by).toBe(`${BRIDGE_PRINCIPAL}+github-bridge`);
    expect(task.task.claim.actor).toBe(`${BRIDGE_PRINCIPAL}+reviewer`);
    const taskId = task.id;

    // As the deployment's rewrite delivers it, when the function sees the rewritten URL.
    const completed = await fetch(
      `${rehearsal.boardGatewayUrl}?board-path=tasks/${taskId}/complete`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${REVIEWER_ACCESS_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ epoch: claim.epoch, token: claim.token }),
      },
    );
    expect(completed.status).toBe(200);
  });
});

/**
 * A PR opened through the built webhook function, whose review task the reviewer claims and
 * completes with an accepted FAIL report: the task id.
 */
async function reviewerCompleted(
  fixture: typeof PR & { files: { filename: string; patch: string }[] },
  deliveryId: string,
): Promise<string> {
  rehearsal.github.addPullRequest(fixture);
  rehearsal.github.install(77, [PR.repositoryId], { metadata: "read", pull_requests: "write" });
  const opened = JSON.stringify(pullRequestEvent(fixture));
  const admitted = await post(opened, {
    "x-hub-signature-256": sign(opened),
    "x-github-delivery": deliveryId,
  });
  const { taskId } = (await admitted.json()) as { taskId: string };
  await reviewerCompletes(rehearsal, taskId);
  return taskId;
}
