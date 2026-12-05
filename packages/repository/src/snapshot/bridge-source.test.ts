import { agentCredential } from "@access-guild/agent-worker/board-access";
import { type AgentBoard, startAgentBoard } from "@access-guild/agent-worker/testing/agent-board";
import { BUILD_CHANNEL } from "@access-guild/agent-worker/testing/build-task";
import {
  admitPullRequestTask,
  reviewRequest,
} from "@access-guild/agent-worker/testing/review-request";
import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeRepositorySource } from "./bridge-source.ts";
import type { RepositoryRemote } from "./repository-workspace.ts";

const ROLE_KIND = REVIEW_TASK_KIND;

let board: AgentBoard;

beforeEach(async () => {
  board = await startAgentBoard({ role: "reviewer", channel: BUILD_CHANNEL });
});

afterEach(async () => {
  vi.useRealTimers();
  board.intercept(null);
  await board.close();
});

describe("repository access through the bridge", () => {
  it("gets repository access for a claimed task with a paired machine's session token", async () => {
    await board.pair("laptop");
    const credential = agentCredential(board.settings, "reviewer");
    const { github, url } = board.gateway.repositoryAccess;
    const request = reviewRequest();
    github.addPullRequest({
      owner: "acme",
      repo: "web",
      repositoryId: request.repository.id,
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    });
    github.install(77, [request.repository.id], { metadata: "read", contents: "read" });
    const { id } = await admitPullRequestTask(board.bridge, ROLE_KIND, request, BUILD_CHANNEL);
    await board.agent.tasks.claim(id, { lease: 300 });

    const source = bridgeRepositorySource({
      bridgeUrl: url,
      credential,
      taskId: id,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      headSha: request.pullRequest.head.sha,
      signal: AbortSignal.timeout(10_000),
    });
    const remote: RepositoryRemote = await source.remote({ refresh: false });
    expect(remote.token).toBe(github.mintedTokens.at(-1));
  });
});
