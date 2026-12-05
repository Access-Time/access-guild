import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BoardGateway,
  GATEWAY_ADMIN_SECRET,
  startBoardGateway,
} from "../testing/board-gateway.ts";
import { BRIDGE_PRINCIPAL } from "../testing/bridge-board.ts";
import { issueSessionToken } from "./agent-credentials.ts";

const CHANNEL = "review";
const REVIEWER = `${BRIDGE_PRINCIPAL}+reviewer`;
const EXPLAINER = `${BRIDGE_PRINCIPAL}+explainer`;
const SESSION_TOKEN = issueSessionToken(GATEWAY_ADMIN_SECRET, {
  name: "laptop",
  role: "reviewer",
  fingerprint: "SHA256:laptop",
}).token;
const EXPLAINER_TOKEN = issueSessionToken(GATEWAY_ADMIN_SECRET, {
  name: "laptop",
  role: "explainer",
  fingerprint: "SHA256:laptop",
}).token;

let gateway: BoardGateway;

beforeEach(async () => {
  gateway = await startBoardGateway(CHANNEL);
});

afterEach(async () => {
  await gateway.close();
});

function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${gateway.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${SESSION_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

interface Claimed {
  task: { id: string; task: { state: string; by: string; claim: { actor: string } | null } } | null;
  claim?: { epoch: number; token: string; until: string };
}

async function admitted(text = "review acme/web#12"): Promise<string> {
  const { task } = await gateway.producer.tasks.create(CHANNEL, {
    text,
    labels: { kind: "review" },
    noSync: true,
  });
  return task.id;
}

async function claimNext(body: Record<string, unknown> = { wait: 0 }): Promise<Claimed> {
  const response = await call("POST", "/tasks/claim", body);
  expect(response.status).toBe(200);
  return (await response.json()) as Claimed;
}

describe("Board gateway", () => {
  it("answers me as the reviewer profile of the bridge's principal, narrowed to the review channel", async () => {
    const response = await call("GET", "/me");

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      actor: REVIEWER,
      principal: BRIDGE_PRINCIPAL,
      profile: "reviewer",
      can: { [CHANNEL]: expect.arrayContaining(["read", "post", "label"]) },
    });
  });

  it("works a review task from claim-and-wait to completion as the reviewer", async () => {
    const id = await admitted();

    const { task, claim } = await claimNext({ wait: 1 });
    expect(task?.id).toBe(id);
    expect(task?.task.claim?.actor).toBe(REVIEWER);
    const fence = { epoch: claim?.epoch, token: claim?.token };

    const thread = await call("GET", `/messages/${id}`);
    expect(thread.status).toBe(200);
    expect(((await thread.json()) as { message: { text: string } }).message.text).toBe(
      "review acme/web#12",
    );

    const renewed = await call("POST", `/tasks/${id}/renew`, { ...fence, lease: 600 });
    expect(renewed.status).toBe(200);

    const report = JSON.stringify({ schema: "review-report", findings: [] });
    const upload = await fetch(`${gateway.url}/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SESSION_TOKEN}`,
        "content-type": "application/json",
        "x-board-filename": "review-report.json",
      },
      body: report,
    });
    expect(upload.status).toBe(201);
    const { attachment } = (await upload.json()) as { attachment: { id: string; name: string } };
    expect(attachment.name).toBe("review-report.json");

    const reply = await call("POST", "/messages", {
      re: id,
      text: "review report",
      attachments: [attachment.id],
    });
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { message: { by: { actor: string } } }).message.by.actor).toBe(
      REVIEWER,
    );

    const download = await call("GET", `/attachments/${attachment.id}`);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(report);
    expect(download.headers.get("cache-control")).toBe("no-store");

    const completed = await call("POST", `/tasks/${id}/complete`, { ...fence, result: "reviewed" });
    expect(completed.status).toBe(200);
    expect(
      ((await completed.json()) as { task: { task: { state: string } } }).task.task.state,
    ).toBe("completed");
  });

  it("claims by id, then releases, fails and blocks claims as the reviewer", async () => {
    const [released, failed, blocked] = [await admitted(), await admitted(), await admitted()];
    const claimById = async (id: string) => {
      const response = await call("POST", `/tasks/${id}/claim`, { lease: 300 });
      expect(response.status).toBe(200);
      const { claim } = (await response.json()) as Required<Claimed>;
      return { epoch: claim.epoch, token: claim.token };
    };

    const release = await call("POST", `/tasks/${released}/release`, await claimById(released));
    const fail = await call("POST", `/tasks/${failed}/fail`, {
      ...(await claimById(failed)),
      reason: "analysis failed",
    });
    const block = await call("POST", `/tasks/${blocked}/block`, {
      ...(await claimById(blocked)),
      reason: "budget exhausted",
    });

    expect([release.status, fail.status, block.status]).toEqual([200, 200, 200]);
    const states = await Promise.all(
      [released, failed, blocked].map(async (id) => {
        const { message } = await gateway.board.team.thread(id, { limit: 1 });
        return message.task?.state;
      }),
    );
    expect(states).toEqual(["ready", "failed", "blocked"]);
  });

  it("reads the feed once, without waiting", async () => {
    const id = await admitted();

    const response = await call("GET", `/events?channel=${CHANNEL}&after=0&wait=0`);

    expect(response.status).toBe(200);
    const { events } = (await response.json()) as { events: { message?: { id: string } }[] };
    expect(events.map((event) => event.message?.id)).toContain(id);
  });

  it("passes Board's errors through unchanged", async () => {
    const id = await admitted();
    const { claim } = await claimNext();
    await gateway.board.team.tasks.cancel(id, "superseded");

    const lost = await call("POST", `/tasks/${id}/complete`, {
      epoch: claim?.epoch,
      token: claim?.token,
    });
    const missing = await call("GET", "/messages/999999");

    expect(lost.status).toBe(409);
    expect(await lost.json()).toMatchObject({ error: { code: "claim_lost" } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "message_not_found" } });
  });

  it("drops the caller's profile, narrowing and credential headers for its own", async () => {
    const before = gateway.board.requests.length;
    const response = await call("GET", "/me", undefined, {
      "x-board-profile": "bridge",
      "x-board-can": "*=all",
    });

    expect(await response.json()).toMatchObject({ actor: REVIEWER, profile: "reviewer" });
    expect(gateway.board.requests.slice(before)).toEqual([
      expect.objectContaining({
        path: "/me",
        profile: "reviewer",
        can: `${CHANNEL}=read,post,label`,
      }),
    ]);
  });

  it("claims only review tasks in the review channel the bridge admitted, whatever the caller asks", async () => {
    const operator = await gateway.board.team.tasks.create(CHANNEL, {
      text: "operator task",
      labels: { kind: "review" },
      noSync: true,
    });
    await gateway.producer.tasks.create(CHANNEL, {
      text: "not a review",
      labels: { kind: "chore" },
      noSync: true,
    });
    const review = await admitted();

    const { task } = await claimNext({
      channel: "other",
      label: { kind: "chore" },
      from: [operator.task.task?.owner],
      wait: 0,
    });

    expect(task?.id).toBe(review);
    expect((await claimNext()).task).toBeNull();
  });

  it("never lets claim-and-wait hold longer than 25 seconds", async () => {
    await admitted();
    const before = gateway.board.requests.length;

    await claimNext({ wait: 300 });

    const forwarded = gateway.board.requests.slice(before).find((r) => r.path === "/tasks/claim");
    expect(JSON.parse(forwarded?.body ?? "{}")).toMatchObject({ wait: 25 });
  });

  it.each([
    [
      "task creation",
      "POST",
      "/tasks",
      { channel: CHANNEL, text: "forged", labels: { kind: "review" } },
    ],
    ["task batch", "POST", "/tasks/batch", { channel: CHANNEL, tasks: [{ text: "forged" }] }],
    ["a task of a thread", "POST", "/tasks", { re: "1" }],
    ["top-level post", "POST", "/messages", { channel: CHANNEL, text: "forged" }],
    [
      "a reply with a chosen id",
      "POST",
      "/messages",
      { re: "1", text: "forged", id: "publication:1:e1:a1:pending" },
    ],
    [
      "a reply with the bridge principal's key id",
      "POST",
      "/messages",
      { re: "1", text: "forged", id: `key:${BRIDGE_PRINCIPAL}:${"0".repeat(32)}` },
    ],
    ["edit", "POST", "/messages/1/edit", { text: "changed" }],
    ["delete", "POST", "/messages/1/delete", {}],
    ["reaction", "POST", "/messages/1/reactions", { emoji: "eyes" }],
    ["label change", "POST", "/messages/1/labels", { set: { kind: "chore" } }],
    ["grant", "POST", "/grants", { principals: [], can: {} }],
    ["grant listing", "GET", "/grants", undefined],
    ["watcher", "POST", "/watchers", { watch: [] }],
    ["watcher pull", "GET", "/watchers/matches", undefined],
    ["sync", "POST", "/messages/1/sync", { target: "slack:#review" }],
    ["task cancel", "POST", "/tasks/1/cancel", { reason: "no" }],
    ["task reopen", "POST", "/tasks/1/reopen", undefined],
    ["direct upload", "POST", "/attachments/uploads", { name: "a", type: "text/plain", size: 1 }],
    ["positive feed wait", "GET", "/events?wait=5", undefined],
    ["unknown route", "GET", "/channels", undefined],
    ["an escaped path", "GET", "/messages/..%2Fgrants", undefined],
  ])("refuses %s with 403 before Board is called", async (_name, method, path, body) => {
    const before = gateway.board.requests.length;

    const response = await call(method, path, body);

    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(
      /Board gateway/,
    );
    expect(gateway.board.requests.length).toBe(before);
  });

  it("refuses the event stream with 403 before Board is called", async () => {
    const before = gateway.board.requests.length;

    const response = await call("GET", `/events?channel=${CHANNEL}`, undefined, {
      accept: "text/event-stream",
    });

    expect(response.status).toBe(403);
    expect(gateway.board.requests.length).toBe(before);
  });

  it("refuses a missing or wrong session token before Board is called", async () => {
    const forged = issueSessionToken("another-admin-secret-0123456789abcdef", {
      name: "laptop",
      role: "reviewer",
      fingerprint: "SHA256:laptop",
    }).token;
    for (const authorization of [
      undefined,
      "Bearer wrong-key-0123456789abcdef0123456789",
      `Bearer ${forged}`,
      `Basic ${SESSION_TOKEN}`,
    ]) {
      const response = await fetch(`${gateway.url}/me`, {
        headers: authorization ? { authorization } : {},
      });
      expect(response.status).toBe(401);
    }
    expect(gateway.board.requests).toEqual([]);
  });

  it("refuses every request while AGENT_ADMIN_SECRET is unset or short, naming it", async () => {
    for (const secret of [undefined, "short"]) {
      if (secret === undefined) delete gateway.config.agentAdminSecret;
      else gateway.config.agentAdminSecret = secret;
      const response = await call("GET", "/me");
      expect(response.status).toBe(500);
      expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(
        /AGENT_ADMIN_SECRET/,
      );
    }
    expect(gateway.board.requests).toEqual([]);
  });

  it("logs each request's route and outcome, never the session token, a claim token or message text", async () => {
    const id = await admitted("secret task text");
    const { claim } = await claimNext();
    await call("POST", "/messages", { re: id, text: "secret reply text" });
    await call("POST", `/tasks/${id}/complete`, { epoch: claim?.epoch, token: claim?.token });
    await call("POST", "/tasks", { channel: CHANNEL, text: "secret forged text" });
    await fetch(`${gateway.url}/me`, { headers: { authorization: "Bearer guessed" } });

    expect(gateway.logs).toEqual([
      expect.objectContaining({
        route: "POST /tasks/claim",
        method: "POST",
        status: 200,
        outcome: "forwarded",
      }),
      expect.objectContaining({ route: "POST /messages", status: 201, outcome: "forwarded" }),
      expect.objectContaining({ route: "POST /tasks/:id/<claim write>", id, status: 200 }),
      expect.objectContaining({ route: "unknown", status: 403, outcome: "rejected" }),
      expect.objectContaining({ route: "GET /me", status: 401, outcome: "rejected" }),
    ]);
    const logged = JSON.stringify(gateway.logs);
    for (const secret of [SESSION_TOKEN, claim?.token ?? "no token", "secret"]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("Board gateway for the explainer", () => {
  const asExplainer = { authorization: `Bearer ${EXPLAINER_TOKEN}` };

  async function explainTask(text = "explain acme/web#12"): Promise<string> {
    const { task } = await gateway.producer.tasks.create(CHANNEL, {
      text,
      labels: { kind: "explain" },
      noSync: true,
    });
    return task.id;
  }

  it("answers me as the explainer profile of the bridge's principal, narrowed to the review channel", async () => {
    const response = await call("GET", "/me", undefined, asExplainer);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      actor: EXPLAINER,
      principal: BRIDGE_PRINCIPAL,
      profile: "explainer",
      can: { [CHANNEL]: expect.arrayContaining(["read", "post", "label"]) },
    });
  });

  it("claims only explain tasks for an explainer session and only review tasks for a reviewer session", async () => {
    const review = await admitted();
    const explain = await explainTask();
    const before = gateway.board.requests.length;

    const explainerClaim = await call(
      "POST",
      "/tasks/claim",
      { label: { kind: "review" }, wait: 0 },
      asExplainer,
    );
    const claimed = (await explainerClaim.json()) as Claimed;

    expect(claimed.task?.id).toBe(explain);
    expect(claimed.task?.task.claim?.actor).toBe(EXPLAINER);
    const forwarded = gateway.board.requests.slice(before).find((r) => r.path === "/tasks/claim");
    expect(forwarded).toMatchObject({ profile: "explainer", can: `${CHANNEL}=read,post,label` });
    expect(JSON.parse(forwarded?.body ?? "{}")).toMatchObject({ label: { kind: "explain" } });
    const nothingLeft = await call("POST", "/tasks/claim", { wait: 0 }, asExplainer);
    expect(((await nothingLeft.json()) as Claimed).task).toBeNull();
    expect((await claimNext({ label: { kind: "explain" }, wait: 0 })).task?.id).toBe(review);
  });

  it("writes an explainer's reply as the explainer profile", async () => {
    const id = await explainTask();
    await call("POST", "/tasks/claim", { wait: 0 }, asExplainer);

    const reply = await call(
      "POST",
      "/messages",
      { re: id, text: "walkthrough report" },
      asExplainer,
    );

    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { message: { by: { actor: string } } }).message.by.actor).toBe(
      EXPLAINER,
    );
  });
});
