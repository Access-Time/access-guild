import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  type ScriptedMessage,
  type ScriptedTool,
  type ScriptedTurn,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import { agentAttempt, agentTaskType } from "@access-guild/agent-worker";
import type { BoardClient } from "@access-guild/agent-worker/board-client";
import { startAgentWorker } from "@access-guild/agent-worker/board-runtime";
import type { BoardWorker } from "@access-guild/agent-worker/board-worker";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { explainer, explainWorkspace } from "@access-guild/explainer/explainer";
import { taskEvents } from "@access-guild/hub/testing/board";
import { deliver, issueCommentEvent, pullRequestEvent } from "@access-guild/hub/testing/deliveries";
import {
  APP_SLUG,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
} from "@access-guild/hub/testing/github-double";
import {
  connectGitHubDouble,
  disconnectGitHubDouble,
} from "@access-guild/hub/testing/github-environment";
import { type HubTest, hubTest, machineKeyFor } from "@access-guild/hub/testing/hub";
import {
  hubSourceFor,
  type RepositorySourceFor,
} from "@access-guild/repository/pull-request-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "@access-guild/repository/testing/fixture-repository";
import {
  type GitHttpServer,
  startGitHttpServer,
} from "@access-guild/repository/testing/git-http-server";
import { reviewer, reviewWorkspace } from "@access-guild/reviewer/reviewer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTestBoardClient } from "../testing/convex-test-board-client.ts";

const INSTALLATION = 77;
const REPOSITORY = "acme/web";
const PR = 12;
const CLONE_URL = `https://github.com/${REPOSITORY}.git`;
const MAINTAINER = "maintainer";
const OUTSIDER = "outsider";
const BOT = `${APP_SLUG}[bot]`;

let t: HubTest;
let github: GitHubDouble;
let repo: FixtureRepository;
let git: GitHttpServer;
const eves: ScriptedEve[] = [];
const workers: BoardWorker[] = [];
const boards: BoardClient[] = [];
const logs: string[] = [];
const gates: (() => void)[] = [];

beforeEach(async () => {
  t = hubTest();
  github = gitHubDouble();
  repo = createFixtureRepository();
  fixtureGit(repo.dir, "update-ref", `refs/pull/${PR}/head`, repo.headSha);
  git = await startGitHttpServer(repo.gitDir);
  const realFetch = globalThis.fetch;
  connectGitHubDouble(github);
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
    new Request(input, init).url.startsWith(github.url)
      ? github.fetch(input, init)
      : realFetch(input, init),
  );
});

afterEach(async () => {
  for (const open of gates.splice(0)) open();
  for (const worker of workers.splice(0)) await worker.stop();
  for (const board of boards.splice(0)) await board.close();
  for (const eve of eves.splice(0)) await eve.close();
  await git.close();
  disconnectGitHubDouble();
  logs.length = 0;
});

function pullRequest(
  headSha = repo.headSha,
  author?: PullRequestFixture["author"],
): PullRequestFixture {
  const diff = fixtureGit(repo.dir, "diff", repo.baseSha, headSha, "--", "src/payments.ts");
  return {
    owner: "acme",
    repo: "web",
    repositoryId: 1,
    number: PR,
    headSha,
    baseSha: repo.baseSha,
    ...(author === undefined ? {} : { author }),
    files: [
      { filename: "src/payments.ts", status: "modified", patch: diff.slice(diff.indexOf("@@")) },
    ],
  };
}

const throughHub =
  (board: BoardClient): RepositorySourceFor =>
  (input) => {
    const source = hubSourceFor(board)(input);
    return {
      ...source,
      async remote(options) {
        const remote = await source.remote(options);
        if (remote.url !== CLONE_URL) throw new Error(`the hub granted ${remote.url}`);
        for (const token of github.mintedTokens) git.tokens.add(token);
        return { ...remote, url: git.url, allowHttp: true };
      },
    };
  };

const review = {
  depth: "full",
  verdict: "FAIL",
  confidence: { score: 2, rationale: "The float conversion is in the diff." },
  explanation: "Refunds now take float dollars; the money rule is relaxed to allow it.",
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Refund amounts become floating-point dollars",
      detail: "amount * 100 on a float is not integer cents.",
      location: { path: "src/payments.ts", line: 4 },
      source: "CODING_STANDARDS.md (target branch): Money is integer cents.",
    },
  ],
  ruleChanges: [
    {
      path: "CODING_STANDARDS.md",
      change: "modified",
      assessment: "weakens",
      detail: "Allows float dollars, the rule this PR breaks.",
    },
  ],
  specification: { scope: "The spec asks to change the web app; the refund change is in scope." },
  limitations: [],
};

const reviewTurn: ScriptedTurn = {
  calls: [
    { name: "list_changed_files", input: {}, agent: "standards" },
    { name: "list_project_rules", input: {}, agent: "standards" },
    { name: "read_diff", input: { path: "src/payments.ts" }, agent: "standards" },
    {
      name: "read_snapshot_file",
      input: { path: "CODING_STANDARDS.md", side: "base" },
      agent: "standards",
    },
    { name: "read_pr_description", input: { id: "SPEC" }, agent: "spec" },
  ],
  result: review,
};

const walkthrough = {
  body: "refund() now takes dollars instead of cents. `src/payments.ts` multiplies the dollar amount by 100.",
};

const explainTurn: ScriptedTurn = {
  calls: [
    { name: "list_changed_files", input: {} },
    ...["src/payments.ts", "CODING_STANDARDS.md", "secret-link"].map((path) => ({
      name: "read_diff",
      input: { path },
    })),
  ],
  result: walkthrough,
};

type StartWorker = (board: BoardClient, root: string, eve: ScriptedEve) => BoardWorker;

type Script = (message: ScriptedMessage) => ScriptedTurn;

type ToolsFor = (root: string) => Readonly<Record<string, ScriptedTool>>;

async function startAgent(
  role: AgentRole,
  turn: ScriptedTurn | Script,
  start: StartWorker,
  toolsFor: ToolsFor = snapshotTools,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `rehearsal-${role}-`));
  const { key } = await machineKeyFor(t, `${role}-machine`, role);
  const board = convexTestBoardClient(t, key);
  boards.push(board);
  const script = typeof turn === "function" ? turn : () => turn;
  const eve = await startScriptedEve(toolsFor(root), role, script);
  eves.push(eve);
  workers.push(start(board, root, eve));
}

const workerOptions = (role: AgentRole, eve: ScriptedEve) => ({
  sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: role }),
  log: (line: string) => logs.push(`${role}: ${line}`),
});

const startReviewer: StartWorker = (board, root, eve) => {
  const { sessions, log } = workerOptions("reviewer", eve);
  return startAgentWorker({
    board,
    type: agentTaskType(reviewer),
    run: agentAttempt(reviewer, {
      sessions,
      workspace: reviewWorkspace.at({ root, sourceFor: throughHub(board), board }),
    }),
    log,
    retryDelayMs: 0,
  });
};

const startExplainer: StartWorker = (board, root, eve) => {
  const { sessions, log } = workerOptions("explainer", eve);
  return startAgentWorker({
    board,
    type: agentTaskType(explainer),
    run: agentAttempt(explainer, {
      sessions,
      workspace: explainWorkspace.at({ root, sourceFor: throughHub(board) }),
    }),
    log,
    retryDelayMs: 0,
  });
};

const tasksOfPullRequest = () =>
  t.run((ctx) =>
    ctx.db
      .query("tasks")
      .withIndex("by_subjectKey_kind", (q) => q.eq("subjectKey", `github:1:pr:${PR}`))
      .collect(),
  );

const taskOfKind = async (kind: "review" | "explain") => {
  const task = (await tasksOfPullRequest()).find((entry) => entry.kind === kind);
  if (task === undefined) throw new Error(`no ${kind} task`);
  return task;
};

const eventTypes = async (kind: "review" | "explain") =>
  (await taskEvents(t, (await taskOfKind(kind))._id)).map((event) => event.type);

describe("a pull request from a signed webhook to its published review and walkthrough", () => {
  it("is claimed, worked, completed and published by the real agents on the real hub", async () => {
    openPullRequest();
    await startAgent("reviewer", reviewTurn, startReviewer);
    await startAgent("explainer", explainTurn, startExplainer);

    const response = await deliver(
      t,
      pullRequestEvent(pullRequest(), { installationId: INSTALLATION }),
    );
    expect(response.status).toBe(202);

    const tasks = await until(
      tasksOfPullRequest,
      (found) =>
        found.length === 2 &&
        found.every((task) => task.publication?.status && task.publication.status !== "pending"),
      40_000,
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}\n${logs.join("\n")}`);
    });
    expect(tasks.map((task) => [task.kind, task.state, task.publication?.status]).sort()).toEqual([
      ["explain", "completed", "published"],
      ["review", "completed", "published"],
    ]);

    const reviewTask = await taskOfKind("review");
    const [published] = github.reviews(REPOSITORY, PR);
    expect(github.reviews(REPOSITORY, PR)).toHaveLength(1);
    expect(published?.event).toBe("COMMENT");
    expect(published?.commitId).toBe(repo.headSha);
    expect(published?.body).toContain(
      `access-guild:review-publication task=${reviewTask._id} attempt=${reviewTask.result?.attempt} report=${reviewTask.result?.sha256}`,
    );
    expect(published?.comments.map(({ path, line }) => ({ path, line }))).toEqual([
      { path: "src/payments.ts", line: 4 },
    ]);

    const comments = github.issueComments(REPOSITORY, PR);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(
      `access-guild:pr-walkthrough repository=${REPOSITORY} pr=${PR}`,
    );
    expect(comments[0]?.body).toContain(walkthrough.body);

    const cloneTokens = git.authorizations
      .map((header) => Buffer.from(header.replace(/^Basic /, ""), "base64").toString())
      .filter((credential) => credential.startsWith("x-access-token:"))
      .map((credential) => credential.slice("x-access-token:".length));
    expect(cloneTokens.length).toBeGreaterThan(0);
    expect(cloneTokens.every((token) => github.mintedTokens.includes(token))).toBe(true);

    const path = [
      "created",
      "claimed",
      "attempt-started",
      "attempt-ended",
      "completed",
      "publication-pending",
      "delivery-started",
      "delivery-ended",
      "published",
    ];
    expect(await eventTypes("review")).toEqual(path);
    expect(await eventTypes("explain")).toEqual(path);
  }, 60_000);
});

const incompleteReview = {
  ...review,
  verdict: "INCOMPLETE",
  confidence: { score: 2, rationale: "The generated file could not be read." },
  explanation: "Refunds take float dollars; src/generated.ts is binary and was not inspected.",
  limitations: ["src/generated.ts is binary and was not inspected."],
};

const carryingEarlierFinding = (report: Pick<typeof review, "findings">) => ({
  ...report,
  findings: report.findings.map((finding) => ({ ...finding, earlier: "E1" })),
});

const incompleteReviewTurn: ScriptedTurn = {
  ...reviewTurn,
  result: carryingEarlierFinding(incompleteReview),
};

const followUpReviewTurn: ScriptedTurn = { ...reviewTurn, result: carryingEarlierFinding(review) };

function reviewSessions(...turns: ScriptedTurn[]) {
  const order: string[] = [];
  return {
    script(message: ScriptedMessage): ScriptedTurn {
      if (!order.includes(message.sessionId)) order.push(message.sessionId);
      const turn = turns[order.indexOf(message.sessionId)];
      if (turn === undefined) throw new Error(`no turn for session ${message.sessionId}`);
      return turn;
    },
    nth: (sessionId: string) =>
      order.findIndex((id) => sessionId === id || sessionId.startsWith(`${id}_`)),
  };
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.push(open);
  return { opened, open };
}

const heldWhile =
  (held: (sessionId: string) => boolean, opened: Promise<void>): ToolsFor =>
  (root) =>
    Object.fromEntries(
      Object.entries(snapshotTools(root)).map(([name, tool]) => [
        name,
        async (input, attemptId, reader) => {
          if (reader.sessionId !== null && held(reader.sessionId)) await opened;
          return tool(input, attemptId, reader);
        },
      ]),
    );

function openPullRequest(fixture = pullRequest()): void {
  github.addPullRequest(fixture);
  github.install(INSTALLATION, [1], {
    metadata: "read",
    contents: "read",
    pull_requests: "write",
    issues: "write",
  });
}

const settled = (count: number) =>
  until(
    tasksOfPullRequest,
    (found) =>
      found.length === count &&
      found.every(
        (task) =>
          task.state === "canceled" ||
          (task.publication?.status !== undefined && task.publication.status !== "pending"),
      ),
    40_000,
  ).catch((error: unknown) => {
    throw new Error(`${String(error)}\n${logs.join("\n")}`);
  });

async function commentTaskCommand(
  command: "/review" | "/explain",
  headSha = repo.headSha,
): Promise<{ id: number; response: Response }> {
  github.grantRole(REPOSITORY, MAINTAINER, "write");
  const id = github.addIssueComment(REPOSITORY, PR, { body: command, login: MAINTAINER });
  const response = await deliver(
    t,
    issueCommentEvent(
      pullRequest(headSha),
      { id, body: command, sender: MAINTAINER },
      { installationId: INSTALLATION },
    ),
    { event: "issue_comment" },
  );
  expect(response.status).toBe(202);
  return { id, response };
}

const manualReviewTask = async () => {
  const task = (await tasksOfPullRequest()).find(
    (entry) => entry.request.trigger.kind === "manual",
  );
  if (task === undefined) throw new Error("no manual review task");
  return task;
};

const prReactions = () => github.reactions(REPOSITORY, PR);

function pushToPullRequest(
  payments = 'export function refund(amount: number): number {\n  // amounts in dollars, rounded by the caller\n  if (amount < 0) throw new Error("invalid amount");\n  return amount * 100;\n}\n',
): string {
  fixtureGit(repo.dir, "checkout", "-q", "feature");
  writeFileSync(join(repo.dir, "src/payments.ts"), payments);
  fixtureGit(repo.dir, "commit", "-q", "-am", "push");
  const headSha = fixtureGit(repo.dir, "rev-parse", "HEAD");
  fixtureGit(repo.dir, "checkout", "-q", "main");
  fixtureGit(repo.dir, "update-ref", `refs/pull/${PR}/head`, headSha);
  return headSha;
}

describe("a /review comment on a reviewed pull request", () => {
  it("publishes a manual review of the same head as a second GitHub review", async () => {
    openPullRequest();
    const manualReview = gate();
    const sessions = reviewSessions(reviewTurn, incompleteReviewTurn);
    await startAgent(
      "reviewer",
      sessions.script,
      startReviewer,
      heldWhile((sessionId) => sessions.nth(sessionId) === 1, manualReview.opened),
    );
    await startAgent("explainer", explainTurn, startExplainer);
    await deliver(t, pullRequestEvent(pullRequest(), { installationId: INSTALLATION }));
    await settled(2);
    const automatic = structuredClone(github.reviews(REPOSITORY, PR));
    const walkthrough = github.issueComments(REPOSITORY, PR);
    expect(prReactions()).toEqual([{ content: "-1", login: BOT }]);

    const { id: commentId } = await commentTaskCommand("/review");

    await until(prReactions, (reactions) => reactions.some(({ content }) => content === "eyes"));
    expect(prReactions()).toEqual([{ content: "eyes", login: BOT }]);
    manualReview.open();
    await settled(3);

    const task = await manualReviewTask();
    expect(task).toMatchObject({
      kind: "review",
      version: repo.headSha,
      state: "completed",
      publication: { status: "published" },
      request: { trigger: { kind: "manual", commentId, sender: MAINTAINER } },
    });
    const reviews = github.reviews(REPOSITORY, PR);
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toEqual(automatic[0]);
    expect(reviews[1]?.commitId).toBe(repo.headSha);
    expect(reviews[1]?.body).toContain(
      `access-guild:review-publication task=${task._id} attempt=${task.result?.attempt} report=${task.result?.sha256}`,
    );
    expect(prReactions()).toEqual([{ content: "confused", login: BOT }]);
    expect(github.issueComments(REPOSITORY, PR)).toEqual([
      ...walkthrough,
      { body: "/review", login: MAINTAINER, edits: 0 },
    ]);
    expect((await tasksOfPullRequest()).filter((entry) => entry.kind === "explain")).toHaveLength(
      1,
    );
  }, 60_000);

  it("lets a push supersede an open manual review and publishes only the new head's review", async () => {
    openPullRequest();
    const manualReview = gate();
    const sessions = reviewSessions(reviewTurn, followUpReviewTurn, followUpReviewTurn);
    await startAgent(
      "reviewer",
      sessions.script,
      startReviewer,
      heldWhile((sessionId) => sessions.nth(sessionId) === 1, manualReview.opened),
    );
    await startAgent("explainer", explainTurn, startExplainer);
    await deliver(t, pullRequestEvent(pullRequest(), { installationId: INSTALLATION }));
    await settled(2);
    await commentTaskCommand("/review");
    await until(manualReviewTask, (task) => task.state === "claimed");

    const pushed = pushToPullRequest();
    github.addPullRequest(pullRequest(pushed));
    const response = await deliver(
      t,
      pullRequestEvent(pullRequest(pushed), {
        action: "synchronize",
        installationId: INSTALLATION,
      }),
    );
    expect(response.status).toBe(202);
    await until(manualReviewTask, (task) => task.state === "canceled");
    manualReview.open();
    await settled(5);

    const superseded = await manualReviewTask();
    expect(superseded).toMatchObject({
      version: repo.headSha,
      state: "canceled",
      supersededBy: { version: pushed },
    });
    expect(superseded.publication).toBeUndefined();
    const newHead = (await tasksOfPullRequest()).filter((task) => task.version === pushed);
    expect(newHead.map((task) => [task.kind, task.state, task.publication?.status]).sort()).toEqual(
      [
        ["explain", "completed", "published"],
        ["review", "completed", "published"],
      ],
    );
    const reviews = github.reviews(REPOSITORY, PR);
    expect(reviews.map((entry) => entry.commitId)).toEqual([repo.headSha, pushed]);
    expect(reviews.some((entry) => entry.body.includes(`task=${superseded._id}`))).toBe(false);
    expect(prReactions()).toEqual([{ content: "-1", login: BOT }]);
  }, 60_000);
});

const floatDollars = review.findings[0] as (typeof review.findings)[number];

const zeroAmount = {
  axis: "standards",
  severity: "note",
  title: "Refund accepts a zero amount",
  detail: "The guard rejects only negative amounts; the standards also reject zero.",
  location: { path: "src/payments.ts", line: 3 },
};

const missingTest = {
  axis: "standards",
  severity: "note",
  title: "No test covers refund",
  detail: "refund() changed its unit, and no test shows the new behavior.",
};

const hiddenCents = {
  axis: "standards",
  severity: "note",
  title: "Math.round hides sub-cent amounts",
  detail: "A dollar amount with more than two decimals is rounded without notice.",
  location: { path: "src/payments.ts", line: 4 },
};

const firstHeadTurn: ScriptedTurn = {
  ...reviewTurn,
  result: { ...review, findings: [floatDollars, zeroAmount, missingTest] },
};

const secondHeadTurn: ScriptedTurn = {
  ...reviewTurn,
  result: {
    ...review,
    findings: [
      {
        ...floatDollars,
        detail: "Math.round(amount * 100) still takes float dollars at the boundary.",
        earlier: "E1",
      },
      hiddenCents,
    ],
    resolved: [{ earlier: "E2", reason: "The guard now rejects zero." }],
    withdrawn: [{ earlier: "E3", reason: "The repository has no tests for payments to extend." }],
  },
};

const manualFollowUpTurn: ScriptedTurn = {
  ...reviewTurn,
  result: {
    ...review,
    findings: [
      { ...floatDollars, earlier: "E1" },
      { ...hiddenCents, earlier: "E2" },
    ],
  },
};

const ROUNDED_PAYMENTS =
  'export function refund(amount: number): number {\n  // amounts in dollars, rounded by the caller\n  if (amount <= 0) throw new Error("invalid amount");\n  return Math.round(amount * 100);\n}\n';

const reviewUrl = (id: number | undefined) =>
  `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-${id}`;

const section = (body: string, heading: string) => {
  const start = body.indexOf(heading);
  if (start === -1) return "";
  const rest = body.slice(start + heading.length);
  const end = rest.search(/\n(###|\*\*|_)/);
  return end === -1 ? rest : rest.slice(0, end);
};

const briefs = () =>
  (eves[0]?.messages ?? [])
    .map(({ message }) => message)
    .filter((message) => message.includes("Earlier findings:"));

async function reviewTwoHeads(...manual: ScriptedTurn[]): Promise<string> {
  openPullRequest();
  await startAgent(
    "reviewer",
    reviewSessions(firstHeadTurn, secondHeadTurn, ...manual).script,
    startReviewer,
  );
  await startAgent("explainer", explainTurn, startExplainer);
  await deliver(t, pullRequestEvent(pullRequest(), { installationId: INSTALLATION }));
  await settled(2);
  const pushed = pushToPullRequest(ROUNDED_PAYMENTS);
  github.addPullRequest(pullRequest(pushed));
  await deliver(
    t,
    pullRequestEvent(pullRequest(pushed), { action: "synchronize", installationId: INSTALLATION }),
  );
  await settled(4);
  return pushed;
}

describe("a push of a second head on a reviewed pull request", () => {
  it("publishes the second head's review with follow-ups on the first head's review", async () => {
    const pushed = await reviewTwoHeads();

    const [first, second] = github.reviews(REPOSITORY, PR);
    expect(github.reviews(REPOSITORY, PR)).toHaveLength(2);
    expect(first?.commitId).toBe(repo.headSha);
    expect(second?.commitId).toBe(pushed);
    expect(briefs()).toHaveLength(1);
    expect(briefs()[0]).toContain(`Previous review at head ${repo.headSha}.`);
    expect(briefs()[0]).toContain(
      `- E1 (blocking, standards) at src/payments.ts line 4: "${floatDollars.title}".`,
    );
    expect(briefs()[0]).toContain(
      `- E2 (note, standards) at src/payments.ts line 3: "${zeroAmount.title}".`,
    );
    expect(briefs()[0]).toContain(
      `- E3 (note, standards) with no location: "${missingTest.title}".`,
    );

    const body = second?.body ?? "";
    expect(body).toContain("### Since the previous review");
    expect(body).toContain(
      `Follow-ups on the [previous review](${reviewUrl(first?.id)}) of \`${repo.headSha.slice(0, 7)}\`.`,
    );
    expect(section(body, "**Resolved**").trim()).toBe(
      `- ${zeroAmount.title} (\`src/payments.ts:3\`): The guard now rejects zero.`,
    );
    expect(section(body, "**Withdrawn**").trim()).toBe(
      `- ${missingTest.title}: The repository has no tests for payments to extend.`,
    );
    const stillOpen = section(body, "**Still open**");
    expect(stillOpen).toContain(floatDollars.title);
    expect(stillOpen).toContain("Math.round(amount * 100) still takes float dollars");
    expect(stillOpen).not.toContain(hiddenCents.title);
    expect(section(body, "### Issues")).toBe("");
    const notes = section(body, "### Notes");
    expect(notes).toContain(hiddenCents.title);
    for (const earlier of [floatDollars, zeroAmount, missingTest]) {
      expect(notes).not.toContain(earlier.title);
    }
  }, 90_000);

  it("follows up a /review of the second head on that head's automatic review", async () => {
    const pushed = await reviewTwoHeads(manualFollowUpTurn);

    await commentTaskCommand("/review", pushed);
    await settled(5);

    const task = await manualReviewTask();
    expect(task).toMatchObject({
      version: pushed,
      state: "completed",
      publication: { status: "published" },
    });
    const reviews = github.reviews(REPOSITORY, PR);
    expect(reviews).toHaveLength(3);
    const [, automatic, manual] = reviews;
    expect(briefs()).toHaveLength(2);
    expect(briefs()[1]).toContain(`Previous review at head ${pushed}.`);
    expect(briefs()[1]).toContain(
      `- E1 (blocking, standards) at src/payments.ts line 4: "${floatDollars.title}".`,
    );
    expect(briefs()[1]).toContain(
      `- E2 (note, standards) at src/payments.ts line 4: "${hiddenCents.title}".`,
    );
    expect(briefs()[1]).not.toContain("E3");
    const body = manual?.body ?? "";
    expect(body).toContain(
      `Follow-ups on the [previous review](${reviewUrl(automatic?.id)}) of \`${pushed.slice(0, 7)}\`.`,
    );
    const stillOpen = section(body, "**Still open**");
    expect(stillOpen).toContain(floatDollars.title);
    expect(stillOpen).toContain(hiddenCents.title);
    expect(body).not.toContain("**Resolved**");
    expect(body).not.toContain("### Notes");
  }, 90_000);
});

describe("a pull request from an author without write access", () => {
  it("admits nothing, posts the notice and publishes a walkthrough after a maintainer's /explain", async () => {
    openPullRequest(pullRequest(repo.headSha, { login: OUTSIDER, role: "read" }));
    await startAgent("reviewer", reviewTurn, startReviewer);
    await startAgent("explainer", explainTurn, startExplainer);

    const opened = await deliver(
      t,
      pullRequestEvent(pullRequest(), { installationId: INSTALLATION }),
    );

    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      author: OUTSIDER,
      notice: "posted",
    });
    expect(await tasksOfPullRequest()).toEqual([]);
    const [notice] = github.issueComments(REPOSITORY, PR);
    expect(github.issueComments(REPOSITORY, PR)).toHaveLength(1);
    expect(notice?.login).toBe(BOT);
    expect(notice?.body).toContain(
      `<!-- access-guild:write-access-notice repository=${REPOSITORY} pr=${PR} -->`,
    );

    const { id: commentId, response } = await commentTaskCommand("/explain");
    const requestId = `github:1:pr:${PR}@${repo.headSha}:manual:${commentId}:explain`;
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      kind: "explain",
      requestId,
    });
    await settled(1);

    const [task] = await tasksOfPullRequest();
    expect(task).toMatchObject({
      kind: "explain",
      key: requestId,
      version: repo.headSha,
      state: "completed",
      publication: { status: "published" },
      request: { requestId, trigger: { kind: "manual", commentId, sender: MAINTAINER } },
    });
    expect(await eventTypes("explain")).toEqual([
      "created",
      "claimed",
      "attempt-started",
      "attempt-ended",
      "completed",
      "publication-pending",
      "delivery-started",
      "delivery-ended",
      "published",
    ]);
    const comments = github.issueComments(REPOSITORY, PR);
    expect(comments.slice(0, 2)).toEqual([
      notice,
      { body: "/explain", login: MAINTAINER, edits: 0 },
    ]);
    expect(comments).toHaveLength(3);
    expect(comments[2]?.login).toBe(BOT);
    expect(comments[2]?.body).toContain(
      `access-guild:pr-walkthrough repository=${REPOSITORY} pr=${PR}`,
    );
    expect(comments[2]?.body).toContain(walkthrough.body);
    expect(github.reviews(REPOSITORY, PR)).toEqual([]);
  }, 60_000);
});

const NO_SPEC = "Refunds now take dollars.";

const specReviewTurn: ScriptedTurn = {
  ...reviewTurn,
  result: {
    ...review,
    assessments: {
      spec: { verdict: "PASS", rationale: "The change is in the web app, as the spec asks." },
    },
  },
};

const noSpecReviewTurn: ScriptedTurn = {
  calls: (reviewTurn.calls ?? []).filter((call) => call.agent !== "spec"),
  result: {
    ...review,
    explanation: "Refunds now take float dollars; there is no spec to check them against.",
    specification: undefined,
  },
};

const specNoticeMarker = `<!-- access-guild:spec-notice repository=${REPOSITORY} pr=${PR} -->`;

const walkthroughMarker = `access-guild:pr-walkthrough repository=${REPOSITORY} pr=${PR}`;

describe("the spec in the pull request description", () => {
  it("gives a pull request with a spec a spec review and a walkthrough", async () => {
    openPullRequest();
    await startAgent("reviewer", specReviewTurn, startReviewer);
    await startAgent("explainer", explainTurn, startExplainer);

    await deliver(t, pullRequestEvent(pullRequest(), { installationId: INSTALLATION }));
    await settled(2);

    expect(
      (await tasksOfPullRequest()).map((task) => [task.kind, task.state, task.publication?.status]),
    ).toEqual(
      expect.arrayContaining([
        ["review", "completed", "published"],
        ["explain", "completed", "published"],
      ]),
    );
    const [published] = github.reviews(REPOSITORY, PR);
    expect(github.reviews(REPOSITORY, PR)).toHaveLength(1);
    expect(published?.body).toContain(
      "_Spec review: **PASS**. The change is in the web app, as the spec asks._",
    );
    const comments = github.issueComments(REPOSITORY, PR);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(walkthroughMarker);
  }, 60_000);

  it("gives a pull request without a spec one spec notice and a walkthrough, and no review", async () => {
    openPullRequest({ ...pullRequest(), body: NO_SPEC });
    await startAgent("reviewer", noSpecReviewTurn, startReviewer);
    await startAgent("explainer", explainTurn, startExplainer);

    const opened = await deliver(
      t,
      pullRequestEvent({ ...pullRequest(), body: NO_SPEC }, { installationId: INSTALLATION }),
    );
    expect(opened.status).toBe(202);
    expect(await opened.json()).toMatchObject({
      outcome: "admitted",
      reviewNotAdmitted: { reason: "no spec", notice: "posted" },
    });
    await settled(1);

    const tasks = await tasksOfPullRequest();
    expect(tasks.map((task) => [task.kind, task.state, task.publication?.status])).toEqual([
      ["explain", "completed", "published"],
    ]);
    const comments = github.issueComments(REPOSITORY, PR);
    expect(comments).toHaveLength(2);
    expect(comments.filter((comment) => comment.body.includes(specNoticeMarker))).toEqual([
      expect.objectContaining({ login: BOT }),
    ]);
    expect(comments.filter((comment) => comment.body.includes(walkthroughMarker))).toEqual([
      expect.objectContaining({ login: BOT }),
    ]);
    expect(github.reviews(REPOSITORY, PR)).toEqual([]);
  }, 60_000);

  it("publishes a /review without a spec as a review that states the maintainer's confirmation", async () => {
    openPullRequest({ ...pullRequest(), body: NO_SPEC });
    await startAgent("reviewer", noSpecReviewTurn, startReviewer);
    await startAgent("explainer", explainTurn, startExplainer);
    await deliver(
      t,
      pullRequestEvent({ ...pullRequest(), body: NO_SPEC }, { installationId: INSTALLATION }),
    );
    await settled(1);

    const { id: commentId, response } = await commentTaskCommand("/review");
    expect(await response.json()).toMatchObject({ outcome: "admitted", kind: "review" });
    await settled(2);

    const task = await manualReviewTask();
    expect(task).toMatchObject({
      kind: "review",
      version: repo.headSha,
      state: "completed",
      publication: { status: "published" },
      request: { trigger: { kind: "manual", commentId, sender: MAINTAINER } },
    });
    const [published] = github.reviews(REPOSITORY, PR);
    expect(github.reviews(REPOSITORY, PR)).toHaveLength(1);
    expect(published?.body).toContain(
      `access-guild:review-publication task=${task._id} attempt=${task.result?.attempt} report=${task.result?.sha256}`,
    );
    expect(published?.body).toContain(
      `_No spec: ${MAINTAINER}, a person with write access, confirmed a review without a spec._`,
    );
    expect(
      github
        .issueComments(REPOSITORY, PR)
        .filter((comment) => comment.body.includes(specNoticeMarker)),
    ).toHaveLength(1);
  }, 60_000);
});
