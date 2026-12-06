import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceUnavailable } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import { reviewRequest } from "@access-guild/agent-worker/testing/review-request";
import type { ReviewRequest } from "@access-guild/contracts";
import { describe, expect, it } from "vitest";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "../../testing/fixture-repository.ts";
import { RepositoryAccessUnconfigured } from "../snapshot/repository-access.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
} from "../snapshot/repository-workspace.ts";
import { pullRequestWorkspace } from "./pull-request-workspace.ts";

const workspace = pullRequestWorkspace({ setting: "TEST_WORKSPACE_DIR", dir: "/var/lib/test" });

const attemptInput = (request: ReviewRequest = reviewRequest()): AttemptInput<ReviewRequest> => ({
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

function fixtureRequest(fixture: FixtureRepository, head = fixture.headSha): ReviewRequest {
  const base = reviewRequest({ head, number: 12 });
  return {
    ...base,
    pullRequest: {
      ...base.pullRequest,
      base: { sha: fixture.baseSha, ref: "main" },
      checkoutRef: "refs/pull/12/head",
    },
  };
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

  it("stops for the operator only when repository access is not set up, and fails just the task when it is refused", async () => {
    for (const [error, kind, message] of [
      [
        new RepositoryAccessUnconfigured("BRIDGE_URL is not set"),
        "config",
        /^Repository access is not set up: BRIDGE_URL is not set$/,
      ],
      [
        new RepositoryAccessRefused(
          "bridge refused repository access (403: acme/web is not an enabled repository)",
        ),
        "access-refused",
        /^Repository access refused: .*acme\/web is not an enabled repository/,
      ],
    ] as const) {
      const failure = await workspace
        .at({ root: root(), sourceFor: () => failing(error) })
        .prepare(attemptInput())
        .catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(AnalysisError);
      expect(failure).toMatchObject({ kind });
      expect((failure as Error).message).toMatch(message);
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
    expect(facts.requirements).toEqual({ sources: [] });
  });
});
