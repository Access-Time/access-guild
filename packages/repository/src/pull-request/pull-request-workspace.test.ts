import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceUnavailable } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import { BoardRefusal } from "@access-guild/agent-worker/board-client";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import { startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { pullRequestTaskRequest } from "@access-guild/agent-worker/testing/pull-request-task-request";
import { describe, expect, it, vi } from "vitest";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "../../testing/fixture-repository.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
} from "../snapshot/repository-workspace.ts";
import { snapshotTools } from "../tools/snapshot-tools.ts";
import type { PullRequestTaskRequest } from "./pull-request-task.ts";
import { pullRequestWorkspace } from "./pull-request-workspace.ts";

const workspace = pullRequestWorkspace({ setting: "TEST_WORKSPACE_DIR", dir: "/var/lib/test" });

const attemptInput = (
  request: PullRequestTaskRequest = pullRequestTaskRequest(),
): AttemptInput<PullRequestTaskRequest> => ({
  request,
  taskId: "812",
  epoch: 1,
  attemptId: "review-812-e1-a1",
  signal: AbortSignal.timeout(30_000),
  recordSession: () => {},
});

const root = () => mkdtempSync(join(tmpdir(), "pull-request-workspace-"));

const failing = (error: Error): RepositorySource => ({
  remote: async () => {
    throw error;
  },
});

function fixtureRequest(
  fixture: FixtureRepository,
  head = fixture.headSha,
): PullRequestTaskRequest {
  return pullRequestTaskRequest({ head, baseSha: fixture.baseSha, number: 12 });
}

const localSource = (fixture: FixtureRepository): RepositorySource => ({
  remote: async () => ({ url: fixture.gitDir, allowFile: true }),
  ci: async () => ({ ci: null, unavailable: "The installation does not grant Checks read." }),
});

describe("the pull request workspace", () => {
  it("takes its directory from its setting, with its default", () => {
    expect(workspace.dir({})).toBe("/var/lib/test");
    expect(workspace.dir({ TEST_WORKSPACE_DIR: "/data/repos" })).toBe("/data/repos");
  });

  it("fails just the task when repository access is refused", async () => {
    const failure = await workspace
      .at({
        root: root(),
        sourceFor: () =>
          failing(new RepositoryAccessRefused("acme/web is not an enabled repository")),
      })
      .prepare(attemptInput())
      .catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(AnalysisError);
    expect(failure).toMatchObject({ kind: "access-refused" });
    expect((failure as Error).message).toBe(
      "Repository access refused: acme/web is not an enabled repository",
    );
  });

  it("leaves a hub refusal to the worker unchanged", async () => {
    const refusal = new BoardRefusal("hub-misconfigured", "GITHUB_APP_ID is not set");
    const failure = await workspace
      .at({ root: root(), sourceFor: () => failing(refusal) })
      .prepare(attemptInput())
      .catch((e: unknown) => e);

    expect(failure).toBe(refusal);
  });

  it("opens on the agent's Board client and asks the hub for the attempt's task and epoch", async () => {
    const fake = startBoardFake();
    try {
      const board = fake.client(fake.machineKey("reviewer-machine", "reviewer"));
      const taskId = fake.admit("review");
      const claim = await board.claim({ taskId, leaseMs: 300_000, deadlineMs: 20 * 60_000 });
      if (claim.status !== "claimed") throw new Error(`the fake answered ${claim.status}`);

      const failure = await workspace
        .open({ TEST_WORKSPACE_DIR: root() }, { role: "reviewer", board })
        .prepare({ ...attemptInput(), taskId, epoch: claim.epoch })
        .catch((e: unknown) => e);

      expect(fake.calls("repositoryAccess").map((call) => call.input)).toEqual([
        { taskId, epoch: claim.epoch },
      ]);
      expect(failure).toMatchObject({
        kind: "access-refused",
        message: "Repository access refused: the fake grants no repository access",
      });
    } finally {
      fake.close();
    }
  });

  it("says the workspace is unavailable when the pinned head cannot be obtained", async () => {
    const fixture = createFixtureRepository();
    const failure = await workspace
      .at({ root: root(), sourceFor: () => localSource(fixture) })
      .prepare(attemptInput(fixtureRequest(fixture, "f".repeat(40))))
      .catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(WorkspaceUnavailable);
    expect((failure as Error).message).toMatch(
      /^The pinned PR snapshot could not be obtained: .*f{40}/,
    );
    expect((failure as WorkspaceUnavailable).reason).toMatch(/f{40}/);
  });

  it("gives the snapshot, its changed files and the requirements as facts, and what the agent adds to them", async () => {
    const fixture = createFixtureRepository();
    const extended = pullRequestWorkspace({
      setting: "TEST_WORKSPACE_DIR",
      dir: "/var/lib/test",
      facts: async (facts) => ({ ...facts, paths: facts.changed.map((file) => file.path) }),
    });

    const facts = await extended
      .at({ root: root(), sourceFor: () => localSource(fixture) })
      .prepare(attemptInput(fixtureRequest(fixture)));

    expect(facts.snapshot.headSha).toBe(fixture.headSha);
    expect(facts.paths).toContain("src/payments.ts");
    expect(facts.requirements).toEqual({ description: { title: "Change 12", body: "" } });
  });

  it("writes the spec and the description from the subject, with no GitHub or web call for them", async () => {
    const fixture = createFixtureRepository();
    const workspaceRoot = root();
    const calls: string[] = [];
    const recording = (fixture: FixtureRepository): RepositorySource => ({
      remote: async () => {
        calls.push("remote");
        return { url: fixture.gitDir, allowFile: true };
      },
      ci: async () => {
        calls.push("ci");
        return { ci: null, unavailable: "The installation does not grant Checks read." };
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const request = pullRequestTaskRequest({
      head: fixture.headSha,
      baseSha: fixture.baseSha,
      number: 12,
      description: {
        title: "Refuse late refunds",
        body: "Closes the refund gap.\n\n## Spec\n\nRefunds are refused after 30 days.",
      },
      spec: "Refunds are refused after 30 days.",
    });

    try {
      await workspace
        .at({ root: workspaceRoot, sourceFor: () => recording(fixture) })
        .prepare(attemptInput(request));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    const tools = snapshotTools(workspaceRoot);
    const reader = { agent: "spec", sessionId: null };
    const spec = await tools.read_pr_description({ id: "SPEC" }, "review-812-e1-a1", reader);
    const description = await tools.read_pr_description({ id: "PR" }, "review-812-e1-a1", reader);
    expect(spec).toMatchObject({ id: "SPEC", content: "Refunds are refused after 30 days." });
    expect(description).toMatchObject({
      id: "PR",
      content:
        "# Refuse late refunds\n\nCloses the refund gap.\n\n## Spec\n\nRefunds are refused after 30 days.",
    });
    expect(calls.every((call) => call === "remote" || call === "ci")).toBe(true);
  });

  it("gives the agent's facts the attempt and the Board client the workspace opened on", async () => {
    const fixture = createFixtureRepository();
    const fake = startBoardFake();
    try {
      const board = fake.client(fake.machineKey("reviewer-machine", "reviewer"));
      const extended = pullRequestWorkspace({
        setting: "TEST_WORKSPACE_DIR",
        dir: "/var/lib/test",
        facts: async (facts, { input, board: held }) => ({
          ...facts,
          attemptId: input.attemptId,
          board: held,
        }),
      });

      const facts = await extended
        .at({ root: root(), sourceFor: () => localSource(fixture), board })
        .prepare(attemptInput(fixtureRequest(fixture)));

      expect(facts.attemptId).toBe("review-812-e1-a1");
      expect(facts.board).toBe(board);
    } finally {
      fake.close();
    }
  });
});
