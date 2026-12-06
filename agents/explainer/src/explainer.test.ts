import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  type ScriptedMessage,
  type ScriptedTurn,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import { agentAttempt } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import { reviewRequest } from "@access-guild/agent-worker/testing/review-request";
import type { ReviewRequest } from "@access-guild/contracts";
import { EXPLAIN_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  parseWalkthroughReport,
  WALKTHROUGH_REPORT_SCHEMA,
} from "@access-guild/contracts/walkthrough-report";
import type { RepositorySource } from "@access-guild/repository/repository-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "@access-guild/repository/testing/fixture-repository";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { explainer, explainWorkspace } from "./explainer.ts";
import type { WalkthroughReportFields } from "./walkthrough-checks.ts";

const MATERIAL_DIFFS = ["src/payments.ts", "CODING_STANDARDS.md", "secret-link"];

const walkthrough = {
  changed:
    "refund() now takes dollars instead of cents. The author also relaxes the money rule in CODING_STANDARDS.md.",
  works:
    "```mermaid\nflowchart LR\n  Caller -->|dollars| refund -->|x 100| Cents\n```\nThe diagram shows the new path: `src/payments.ts` multiplies the dollar amount by 100.",
  risks: "Callers that still pass cents now refund 100 times too much.",
};

let repo: FixtureRepository;
let root: string;
let eve: ScriptedEve | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "explain-workspace-"));
  repo = createFixtureRepository();
});

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

function requestFor(fixture: FixtureRepository): ReviewRequest {
  const base = reviewRequest({ head: fixture.headSha, number: 12, kind: EXPLAIN_TASK_KIND });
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
  async remote() {
    return { url: fixture.gitDir, allowFile: true };
  },
  async ci() {
    return { ci: null, unavailable: "The installation does not grant Checks read." };
  },
});

const readDiffs = (paths: string[] = MATERIAL_DIFFS) => [
  { name: "list_changed_files", input: {} },
  ...paths.map((path) => ({ name: "read_diff", input: { path } })),
];

async function explain(
  script: (message: ScriptedMessage) => ScriptedTurn,
  options: { request?: ReviewRequest; source?: RepositorySource } = {},
): Promise<{
  result: WalkthroughReportFields;
  input: AttemptInput<ReviewRequest>;
  recorded: string[];
}> {
  eve ??= await startScriptedEve(snapshotTools(root), "explainer", script);
  const analysis = agentAttempt(explainer, {
    sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "explainer" }),
    workspace: explainWorkspace.at({ root, sourceFor: () => options.source ?? localSource(repo) }),
  });
  const recorded: string[] = [];
  const input: AttemptInput<ReviewRequest> = {
    request: options.request ?? requestFor(repo),
    taskId: "812",
    epoch: 1,
    attemptId: "explain-812-e1-a1",
    signal: AbortSignal.timeout(30_000),
    recordSession: (sessionId) => recorded.push(sessionId),
  };
  return { result: await analysis(input), input, recorded };
}

const accepted = (result: WalkthroughReportFields, input: AttemptInput<ReviewRequest>) =>
  parseWalkthroughReport({
    schema: WALKTHROUGH_REPORT_SCHEMA,
    binding: {
      taskId: input.taskId,
      attemptId: input.attemptId,
      requestId: input.request.requestId,
      repository: { id: input.request.repository.id, fullName: input.request.repository.fullName },
      pullRequest: {
        number: input.request.pullRequest.number,
        headSha: input.request.pullRequest.head.sha,
        baseSha: input.request.pullRequest.base.sha,
      },
    },
    ...result,
  });

describe("explain analysis", () => {
  it("asks one session for the walkthrough as structured output, naming the snapshot and its files", async () => {
    const { recorded } = await explain(() => ({ calls: readDiffs(), result: walkthrough }));

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(recorded).toEqual(["ses_1"]);
    const [first] = eve?.messages ?? [];
    expect(first?.attempt).toBe("explain-812-e1-a1");
    expect(first?.message).toContain(repo.headSha);
    expect(first?.message).toContain('"src/payments.ts"');
    expect(first?.outputSchema).toMatchObject({
      properties: { changed: {}, works: {}, risks: {} },
      required: ["changed", "works"],
    });
  });

  it("binds the walkthrough with the session and no CI evidence when CI could not be read", async () => {
    const { result, input } = await explain(() => ({ calls: readDiffs(), result: walkthrough }));

    expect(result).toEqual({ walkthrough, externalEvidence: [], sessions: ["ses_1"] });
    expect(accepted(result, input).walkthrough).toEqual(walkthrough);
    expect(eve?.messages).toHaveLength(1);
  });

  it("attributes existing CI results as external evidence", async () => {
    const source: RepositorySource = {
      ...localSource(repo),
      async ci() {
        return {
          ci: {
            source: "GitHub check runs for the head",
            summary: "1 check run; 1 failing: lint",
            checks: [{ name: "lint", status: "completed", conclusion: "failure" }],
          },
        };
      },
    };
    const { result } = await explain(() => ({ calls: readDiffs(), result: walkthrough }), {
      source,
    });

    expect(result.externalEvidence).toEqual([
      {
        kind: "ci",
        source: "GitHub check runs for the head",
        summary: "1 check run; 1 failing: lint",
      },
    ]);
  });

  it("sends a correction to the same session until every material diff was read in full", async () => {
    const { result } = await explain((message) => ({
      calls:
        message.turn === 0 ? readDiffs(["src/payments.ts"]) : readDiffs(MATERIAL_DIFFS.slice(1)),
      result: walkthrough,
    }));

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(eve?.messages).toHaveLength(2);
    expect(eve?.messages[1]?.sessionId).toBe("ses_1");
    expect(eve?.messages[1]?.message).toMatch(/not read in full: CODING_STANDARDS.md, secret-link/);
    expect(eve?.messages[1]?.message).not.toMatch(/src\/payments.ts/);
    expect(result.walkthrough).toEqual(walkthrough);
  });

  it("does not ask for diffs of files it cannot read or that are not material", async () => {
    await explain(() => ({ calls: readDiffs(), result: walkthrough }));

    expect(eve?.messages).toHaveLength(1);
  });

  it("corrects a walkthrough the contract refuses, and never rewrites it in code", async () => {
    const open = { ...walkthrough, works: "```mermaid\nflowchart LR\n  A --> B" };
    const { result } = await explain((message) => ({
      calls: message.turn === 0 ? readDiffs() : [],
      result: message.turn === 0 ? open : walkthrough,
    }));

    expect(eve?.messages).toHaveLength(2);
    expect(eve?.messages[1]?.message).toMatch(/works: every code fence must be closed/);
    expect(result.walkthrough).toEqual(walkthrough);
  });

  it("corrects a reply that is not the walkthrough's shape", async () => {
    const { result } = await explain((message) => ({
      calls: message.turn === 0 ? readDiffs() : [],
      result: message.turn === 0 ? { verdict: "PASS", changed: "x" } : walkthrough,
    }));

    expect(eve?.messages[1]?.message).toMatch(/works/);
    expect(eve?.messages[1]?.message).toMatch(/verdict/);
    expect(result.walkthrough).toEqual(walkthrough);
  });

  it("fails the attempt after two corrections that do not fix the walkthrough", async () => {
    const failure = await explain(() => ({
      calls: readDiffs(["src/payments.ts"]),
      result: walkthrough,
    })).catch((error: unknown) => error);

    expect(eve?.messages).toHaveLength(3);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AnalysisError);
    expect((failure as Error).message).toMatch(
      /^walkthrough rejected after 2 corrections: read the whole diff/,
    );
  });

  it("fails just the task, without a session, when the pinned head cannot be obtained", async () => {
    const request = requestFor(repo);
    const missing = {
      ...request,
      pullRequest: {
        ...request.pullRequest,
        head: { ...request.pullRequest.head, sha: "f".repeat(40) },
      },
    };
    const failure = await explain(() => ({ result: walkthrough }), { request: missing }).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AnalysisError);
    expect((failure as AnalysisError).kind).toBe("access-refused");
    expect((failure as Error).message).toMatch(/f{40}/);
    expect(eve?.sessions).toEqual([]);
  });
});
