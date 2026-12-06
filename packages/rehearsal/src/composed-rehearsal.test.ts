import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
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
import { deliver, pullRequestEvent } from "@access-guild/hub/testing/deliveries";
import {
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

let t: HubTest;
let github: GitHubDouble;
let repo: FixtureRepository;
let git: GitHttpServer;
const eves: ScriptedEve[] = [];
const workers: BoardWorker[] = [];
const boards: BoardClient[] = [];
const logs: string[] = [];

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
  for (const worker of workers.splice(0)) await worker.stop();
  for (const board of boards.splice(0)) await board.close();
  for (const eve of eves.splice(0)) await eve.close();
  await git.close();
  disconnectGitHubDouble();
  logs.length = 0;
});

function pullRequest(): PullRequestFixture {
  const diff = fixtureGit(repo.dir, "diff", repo.baseSha, repo.headSha, "--", "src/payments.ts");
  return {
    owner: "acme",
    repo: "web",
    repositoryId: 1,
    number: PR,
    headSha: repo.headSha,
    baseSha: repo.baseSha,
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
  confidence: { score: 4, rationale: "The float conversion is in the diff." },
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
  ],
  result: review,
};

const walkthrough = {
  changed: "refund() now takes dollars instead of cents.",
  works: "`src/payments.ts` multiplies the dollar amount by 100.",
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

async function startAgent(role: AgentRole, turn: ScriptedTurn, start: StartWorker): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `rehearsal-${role}-`));
  const { key } = await machineKeyFor(t, `${role}-machine`, role);
  const board = convexTestBoardClient(t, key);
  boards.push(board);
  const eve = await startScriptedEve(snapshotTools(root), role, () => turn);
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
      workspace: reviewWorkspace.at({ root, sourceFor: throughHub(board) }),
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
      .withIndex("by_repository_pr_kind", (q) => q.eq("repository", REPOSITORY).eq("pr", PR))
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
    github.addPullRequest(pullRequest());
    github.install(INSTALLATION, [1], {
      metadata: "read",
      contents: "read",
      pull_requests: "write",
      issues: "write",
    });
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
    expect(comments[0]?.body).toContain(walkthrough.changed);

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
