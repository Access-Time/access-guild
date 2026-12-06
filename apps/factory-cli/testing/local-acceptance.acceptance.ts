import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deliveryInit, pullRequestEvent } from "@access-guild/hub/testing/deliveries";
import {
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
} from "@access-guild/hub/testing/github-double";
import { WEBHOOK_SECRET } from "@access-guild/hub/testing/github-environment";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "@access-guild/repository/testing/fixture-repository";
import {
  type GitHttpServer,
  startGitHttpServer,
} from "@access-guild/repository/testing/git-http-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { whoami } from "../src/hub/hub-client.ts";
import { storeMachineKey } from "../src/machine/machine-key.ts";
import { bootstrapState, MODEL_KEY_FILE, replaceSecret } from "../src/machine/state.ts";
import { type AcceptanceCompose, acceptanceCompose } from "./acceptance-compose.ts";
import { type GitHubHttp, serveGitHubDouble } from "./github-http.ts";
import { freePort, type LocalConvex, startLocalConvex } from "./local-convex.ts";
import { type ModelApiDouble, type ModelScript, startModelApiDouble } from "./model-api-double.ts";
import { makeThrowawayCa } from "./throwaway-ca.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const CONTAINER_HOST = "host.docker.internal";
const BIND_HOST = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
const INSTALLATION = 77;
const REPOSITORY = "acme/web";
const FIRST_PR = 12;
const SECOND_PR = 13;
const MODELS = { reviewer: "acceptance-reviewer", explainer: "acceptance-explainer" } as const;
const PUBLISHED_PATH = [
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

interface Task {
  _id: string;
  kind: "review" | "explain";
  pr: number;
  state: string;
  publication?: { status: string };
  result?: { attempt: string; sha256: string };
}

interface TaskEvent {
  _creationTime: number;
  task: string;
  type: string;
}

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

const walkthrough = {
  changed: "refund() now takes dollars instead of cents.",
  works: "`src/payments.ts` multiplies the dollar amount by 100.",
};

const scripts: Record<string, ModelScript> = {
  [MODELS.reviewer]: {
    rounds: [
      [
        { name: "list_changed_files", input: {} },
        { name: "list_project_rules", input: {} },
      ],
      [
        { name: "read_diff", input: { path: "src/payments.ts" } },
        { name: "read_snapshot_file", input: { path: "CODING_STANDARDS.md", side: "base" } },
      ],
    ],
    reply: review,
  },
  [MODELS.explainer]: {
    rounds: [
      [{ name: "list_changed_files", input: {} }],
      ["src/payments.ts", "CODING_STANDARDS.md", "secret-link"].map((path) => ({
        name: "read_diff",
        input: { path },
      })),
    ],
    reply: walkthrough,
  },
};

let work: string;
let repo: FixtureRepository;
let github: GitHubDouble;
let githubHttp: GitHubHttp;
let git: GitHttpServer;
let model: ModelApiDouble;
let hub: LocalConvex;
let compose: AcceptanceCompose;
let repositoryUrl: string;
const machineKeys: Partial<Record<keyof typeof MODELS, string>> = {};

async function until<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (done(last)) return last;
    await new Promise((wait) => setTimeout(wait, 2_000));
  }
  const logs = compose ? await compose.logs() : "";
  throw new Error(
    `${label}: not reached within ${timeoutMs / 1000}s; last: ${JSON.stringify(last)}\n${logs}`,
  );
}

function pullRequest(number: number): PullRequestFixture {
  const diff = fixtureGit(repo.dir, "diff", repo.baseSha, repo.headSha, "--", "src/payments.ts");
  return {
    owner: "acme",
    repo: "web",
    repositoryId: 1,
    number,
    headSha: repo.headSha,
    baseSha: repo.baseSha,
    files: [
      { filename: "src/payments.ts", status: "modified", patch: diff.slice(diff.indexOf("@@")) },
    ],
  };
}

async function sendWebhook(number: number): Promise<Response> {
  const payload = pullRequestEvent(pullRequest(number), { installationId: INSTALLATION });
  const repository = payload.repository as Record<string, unknown>;
  repository.html_url = repositoryUrl;
  return fetch(`${hub.siteUrl}/github/webhook`, deliveryInit(payload));
}

const tasksOf = async (pr: number) =>
  (await hub.documents<Task>("tasks")).filter((task) => task.pr === pr);

const taskOf = async (pr: number, kind: Task["kind"]) => {
  const task = (await tasksOf(pr)).find((entry) => entry.kind === kind);
  if (!task) throw new Error(`no ${kind} task for PR ${pr}`);
  return task;
};

const eventPath = async (task: Task) =>
  (await hub.documents<TaskEvent>("taskEvents"))
    .filter((event) => event.task === task._id)
    .sort((a, b) => a._creationTime - b._creationTime)
    .map((event) => event.type);

const published = (task: Task | undefined) => task?.publication?.status === "published";

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "access-guild-acceptance-"));
  repo = createFixtureRepository();
  const mirror = join(work, "git", "web.git");
  mkdirSync(join(work, "git"));
  fixtureGit(work, "clone", "--quiet", "--mirror", repo.dir, mirror);
  for (const number of [FIRST_PR, SECOND_PR]) {
    fixtureGit(mirror, "update-ref", `refs/pull/${number}/head`, repo.headSha);
  }

  github = gitHubDouble();
  github.install(INSTALLATION, [1], {
    metadata: "read",
    contents: "read",
    pull_requests: "write",
    issues: "write",
  });
  for (const number of [FIRST_PR, SECOND_PR]) github.addPullRequest(pullRequest(number));

  const ca = makeThrowawayCa(join(work, "ca"), [CONTAINER_HOST, "localhost", "127.0.0.1"]);
  git = await startGitHttpServer(mirror, {
    tls: { key: ca.serverKey, cert: ca.serverCert },
    host: BIND_HOST,
  });
  const gitPort = new URL(git.url).port;
  repositoryUrl = `https://${CONTAINER_HOST}:${gitPort}/web`;
  githubHttp = await serveGitHubDouble(github, () => {
    for (const token of github.mintedTokens) git.tokens.add(token);
  });

  const modelKey = randomBytes(24).toString("base64url");
  model = await startModelApiDouble({
    key: modelKey,
    scripts,
    host: BIND_HOST,
    logFile: join(work, "model-api.jsonl"),
  });

  hub = await startLocalConvex({
    dir: join(work, "convex"),
    clientHost: CONTAINER_HOST,
    bindHost: BIND_HOST,
  });
  await hub.deploy();
  await hub.setEnv({
    GITHUB_APP_ID: github.appId,
    GITHUB_APP_PRIVATE_KEY: github.privateKey,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_ALLOWED_REPOSITORIES: REPOSITORY,
    GITHUB_API_URL: githubHttp.url,
  });

  const stateDir = join(work, "state");
  const envFile = join(work, "factory.env");
  const { settings } = bootstrapState({
    stateDir,
    envFile,
    models: MODELS,
    ports: { reviewer: String(await freePort()), explainer: String(await freePort()) },
  });
  replaceSecret(join(stateDir, MODEL_KEY_FILE), `${modelKey}\n`);
  const hubPort = new URL(hub.url).port;
  const lines = Object.entries({
    ...settings,
    MODEL_API_URL: `http://${CONTAINER_HOST}:${model.port}/v1`,
    HUB_URL: `http://${CONTAINER_HOST}:${hubPort}`,
  }).map(([name, value]) => `${name}=${value}`);
  writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600 });

  for (const role of ["reviewer", "explainer"] as const) {
    const made = await hub.run<{ agent: string; key: string }>("agents:makeMachineKey", {
      machine: "acceptance-machine",
      role,
    });
    machineKeys[role] = made.agent;
    await storeMachineKey({ stateDir, role, key: made.key, hub: { url: hub.url, whoami } });
  }

  compose = acceptanceCompose({
    root: ROOT,
    dir: work,
    project: `access-guild-acceptance-${randomBytes(3).toString("hex")}`,
    envFile,
    caFile: ca.caFile,
  });
  await compose.up();
  for (const service of ["reviewer", "explainer"]) {
    await until(
      `${service} running`,
      () => compose.lifecycle(service),
      (status) => status?.state === "running",
      120_000,
    );
  }
}, 1_200_000);

afterAll(async () => {
  await compose?.down().catch((error: unknown) => console.error(String(error)));
  await hub?.close();
  await model?.close();
  await githubHttp?.close();
  await git?.close();
  if (work) rmSync(work, { recursive: true, force: true });
}, 300_000);

describe("local acceptance: the whole pipeline on a local Convex backend", () => {
  it("claims, completes and publishes the review and the walkthrough of a pull request", async () => {
    expect((await sendWebhook(FIRST_PR)).status).toBe(202);

    const tasks = await until(
      "both tasks published",
      () => tasksOf(FIRST_PR),
      (found) => found.length === 2 && found.every(published),
      300_000,
    );
    expect(tasks.map((task) => [task.kind, task.state, task.publication?.status]).sort()).toEqual([
      ["explain", "completed", "published"],
      ["review", "completed", "published"],
    ]);

    const reviewTask = await taskOf(FIRST_PR, "review");
    const reviews = github.reviews(REPOSITORY, FIRST_PR);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.commitId).toBe(repo.headSha);
    expect(reviews[0]?.body).toContain(
      `access-guild:review-publication task=${reviewTask._id} attempt=${reviewTask.result?.attempt} report=${reviewTask.result?.sha256}`,
    );
    const comments = github.issueComments(REPOSITORY, FIRST_PR);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(
      `access-guild:pr-walkthrough repository=${REPOSITORY} pr=${FIRST_PR}`,
    );
    expect(comments[0]?.body).toContain(walkthrough.changed);

    expect(await eventPath(reviewTask)).toEqual(PUBLISHED_PATH);
    expect(await eventPath(await taskOf(FIRST_PR, "explain"))).toEqual(PUBLISHED_PATH);
  }, 600_000);

  it("blocks the reviewer when its machine key is revoked, while the explainer keeps working", async () => {
    await hub.run("agents:revokeMachineKey", { agent: machineKeys.reviewer });

    const blocked = await until(
      "reviewer blocked",
      () => compose.lifecycle("reviewer"),
      (status) => status?.state === "blocked",
      120_000,
    );
    expect(blocked?.problems.join("\n")).toContain("machine key revoked");

    expect((await sendWebhook(SECOND_PR)).status).toBe(202);
    const explainTask = await until(
      "the explain task of the second pull request published",
      () => tasksOf(SECOND_PR),
      (found) => published(found.find((task) => task.kind === "explain")),
      300_000,
    );
    expect(explainTask.find((task) => task.kind === "review")?.state).toBe("ready");
    expect(github.issueComments(REPOSITORY, SECOND_PR)).toHaveLength(1);
    expect(github.reviews(REPOSITORY, SECOND_PR)).toHaveLength(0);
    expect((await compose.lifecycle("explainer"))?.state).toBe("running");
    expect((await compose.lifecycle("reviewer"))?.state).toBe("blocked");
  }, 600_000);
});
