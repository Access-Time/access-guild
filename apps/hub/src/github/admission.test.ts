import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api.js";
import type { Doc } from "../../convex/_generated/dataModel.js";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import { type AdmissionBoard, type AdmissionIntake, admitPullRequest } from "./admission.ts";
import { appJwtSigner } from "./app-jwt.ts";
import { GitHubApp } from "./github-app.ts";

const HEAD = "a".repeat(40);
const NEXT = "c".repeat(40);
const OPENED = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: HEAD,
  baseSha: "b".repeat(40),
};
const REVIEW_KEY = `github:1001:pr:12@${HEAD}:automatic`;

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  github = gitHubDouble();
  github.install(77, [OPENED.repositoryId]);
  github.addPullRequest(OPENED);
  t = hubTest();
});

const intake = (action = "opened"): AdmissionIntake => ({
  number: OPENED.number,
  repository: { id: 1001, fullName: "acme/web", url: "https://github.com/acme/web" },
  installationId: 77,
  webhook: {
    event: "pull_request",
    action,
    deliveryId: "delivery-1",
    installationId: 77,
    receivedAt: "2026-12-06T10:00:00.000Z",
  },
});

function hubBoard(): AdmissionBoard {
  return {
    admit: (kind, request) => t.mutation(internal.admission.admitTask, { kind, request }),
    admitManualTask: (kind, request) =>
      t.mutation(internal.admission.admitManualTask, { kind, request }),
    otherVersions: (kind, of) => t.query(internal.admission.otherVersionTasks, { kind, ...of }),
    supersede: (kind, tasks, version) =>
      t.mutation(internal.admission.supersedeTasks, { kind, tasks, version }),
  };
}

function admit(board: AdmissionBoard = hubBoard(), deadlineMs = 8_000, action = "opened") {
  const deadline = AbortSignal.timeout(deadlineMs);
  return admitPullRequest(intake(action), {
    config: {
      appId: github.appId,
      privateKey: github.privateKey,
      webhookSecret: "unused",
      allowedRepositories: ["acme/web"],
      apiUrl: github.url,
    },
    github: new GitHubApp({
      apiUrl: github.url,
      appJwt: appJwtSigner(github.appId, github.privateKey),
      signal: deadline,
      fetch: github.fetch,
    }),
    board,
    deadline,
  });
}

function tasksOf(kind: TaskKind): Promise<Doc<"tasks">[]> {
  return t.run(async (ctx) =>
    (await ctx.db.query("tasks").collect()).filter((task) => task.kind === kind),
  );
}

const never = () => new Promise<never>(() => {});

describe("the task request contract", () => {
  it("rejects a pull request whose data does not fit the contract, and admits no task", async () => {
    github.addPullRequest({ ...OPENED, headRef: "x".repeat(256) });

    const rejected = await admit();

    expect(rejected).toMatchObject({
      status: 422,
      outcome: "rejected",
      details: { reason: expect.stringContaining("pullRequest.head.ref") },
    });
    expect([...(await tasksOf("review")), ...(await tasksOf("explain"))]).toEqual([]);
  });
});

describe("the description and the spec in the subject", () => {
  it("keeps the PR title, the whole body and its spec section in the subject of both tasks", async () => {
    const body = [
      "## Problem and change",
      "",
      `Retry failed payments. ${"Context. ".repeat(5_000)}`,
      "",
      "## Spec",
      "",
      "Retry a failed payment three times.",
      "",
      "## Validation",
      "",
      "pnpm validate",
    ].join("\n");
    github.addPullRequest({ ...OPENED, title: "Retry failed payments", body });

    expect(await admit()).toMatchObject({ status: 202, outcome: "admitted" });

    for (const kind of ["review", "explain"] as const) {
      const [task] = await tasksOf(kind);
      expect(task?.request.subject).toMatchObject({
        description: { title: "Retry failed payments", body },
        spec: "Retry a failed payment three times.",
      });
    }
  });
});

describe("each kind is admitted on its own", () => {
  it.each([
    ["explain", "review"],
    ["review", "explain"],
  ] as const)(
    "keeps the %s task's failure from stopping the %s task, answers an error, and admits only the missing one on redelivery",
    async (failing, other) => {
      const board = hubBoard();
      const flaky: AdmissionBoard = {
        ...board,
        admit: (kind, request) =>
          kind === failing
            ? Promise.reject(new Error("Board did not answer"))
            : board.admit(kind, request),
      };

      const failed = await admit(flaky);

      expect(failed).toMatchObject({
        status: 503,
        outcome: "failed",
        details: { reason: `Board did not confirm the ${failing} task; retry the delivery` },
      });
      expect(await tasksOf(failing)).toEqual([]);
      const [admitted] = await tasksOf(other);
      expect(admitted?.state).toBe("ready");

      const redelivered = await admit(board);

      expect(redelivered).toMatchObject({ status: 202, outcome: "admitted" });
      expect(await tasksOf(failing)).toHaveLength(1);
      expect((await tasksOf(other)).map((task) => task._id)).toEqual([admitted?._id]);
      const created = await t.run(async (ctx) =>
        (await ctx.db.query("taskEvents").collect()).filter((event) => event.type === "created"),
      );
      expect(created).toHaveLength(2);
    },
  );

  it("still supersedes the older task of a kind whose admission failed", async () => {
    await admit();
    github.addPullRequest({ ...OPENED, headSha: NEXT });
    const board = hubBoard();

    const failed = await admit({
      ...board,
      admit: (kind, request) =>
        kind === "explain"
          ? Promise.reject(new Error("Board did not answer"))
          : board.admit(kind, request),
    });

    expect(failed).toMatchObject({
      status: 503,
      details: {
        reason: "Board did not confirm the explain task; retry the delivery",
        explainRequestId: `github:1001:pr:12@${NEXT}:automatic:explain`,
      },
    });
    const explains = await tasksOf("explain");
    expect(explains.map((task) => [task.version, task.state])).toEqual([[HEAD, "canceled"]]);
  });

  it("reports unrecorded supersession as a failed delivery and records it on redelivery", async () => {
    await admit();
    github.addPullRequest({ ...OPENED, headSha: NEXT });
    const board = hubBoard();

    const failed = await admit({
      ...board,
      supersede: () => Promise.reject(new Error("Board did not answer")),
    });

    expect(failed).toMatchObject({
      status: 503,
      outcome: "failed",
      details: { reason: "Board did not record superseded work; retry the delivery" },
    });
    expect((await tasksOf("review")).find((task) => task.version === HEAD)?.state).toBe("ready");

    const redelivered = await admit(board);

    expect(redelivered.status).toBe(202);
    expect((await tasksOf("review")).find((task) => task.version === HEAD)?.state).toBe("canceled");
    expect(await tasksOf("review")).toHaveLength(2);
  });
});

describe("the admission deadline", () => {
  afterEach(() => {
    github.stalled = false;
  });

  it("fails the delivery in time when Board never confirms a task, and admits on redelivery", async () => {
    const started = performance.now();

    const failed = await admit({ ...hubBoard(), admit: never }, 300);

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failed).toMatchObject({
      status: 503,
      details: {
        reason:
          "Board did not confirm the review task and the explain task in time; retry the delivery",
      },
    });
    expect((await admit()).status).toBe(202);
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([REVIEW_KEY]);
  });

  it("fails the delivery in time when GitHub never answers", async () => {
    github.stalled = true;
    const started = performance.now();

    const failed = await admit(hubBoard(), 300);

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failed).toMatchObject({
      status: 503,
      outcome: "failed",
      details: { reason: expect.stringMatching(/^GitHub unavailable \(.*\); retry the delivery$/) },
    });
    expect(await tasksOf("review")).toEqual([]);
  });
});
