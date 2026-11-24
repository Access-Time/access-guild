import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  REVIEW_REQUEST_SCHEMA,
  type RequirementReference,
  type ReviewRequest,
} from "@access-guild/contracts";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";
import { eveSessions } from "./eve-session.ts";
import { generalReviewAnalysis } from "./general-review.ts";
import { SourceUnavailable } from "./public-page.ts";
import {
  type GitHubReader,
  type RepositorySource,
  repositoryWorkspace,
} from "./repository-workspace.ts";
import { DEFAULT_WORKSPACE_DIR } from "./review-tools.ts";

/**
 * A synthetic review for operator acceptance (`pnpm factory verify --review`), run inside the
 * reviewer container: the fixture repository arrives as a git bundle instead of from GitHub, and
 * everything else is the production path, with the real Eve server, review tools, proxy and model.
 */
export interface AcceptanceFixture {
  attemptId: string;
  /** Base64 git bundle holding `refs/heads/<baseRef>` and `refs/pull/<number>/head`. */
  bundle: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number; baseRef: string; baseSha: string; headSha: string };
  /** Only bind the snapshot to the attempt (for tool probes); run no review. */
  prepareOnly?: boolean;
  /** Requirement sources the request references, as the bridge would extract them. */
  requirements?: RequirementReference[];
  /**
   * The fixture repository's GitHub content, standing in for what the repository access grant
   * reads: issues by number, files by `path@ref`, the PR's title and description. Public links
   * go through the reviewer's real bounded page fetch.
   */
  github?: {
    issues?: Record<string, { title: string; body: string; state?: string }>;
    files?: Record<string, string>;
    pullRequest?: { title: string; body: string };
  };
}

const FIXTURE_TIME = "2026-11-24T00:00:00Z";

/** The fixture's GitHub content behind the same reader the bridge's grant provides. */
function fixtureGitHub(fixture: AcceptanceFixture): GitHubReader {
  const content = fixture.github ?? {};
  return {
    repository: fixture.repository.fullName,
    async pullRequest() {
      if (!content.pullRequest) throw new SourceUnavailable("the fixture PR has no description");
      return { ...content.pullRequest, updatedAt: FIXTURE_TIME };
    },
    async issue(number) {
      const issue = content.issues?.[String(number)];
      if (!issue) throw new SourceUnavailable(`GitHub has no such issue ${number} (404)`);
      return {
        title: issue.title,
        body: issue.body,
        state: issue.state ?? "open",
        updatedAt: FIXTURE_TIME,
        comments: [],
      };
    },
    async file(path, ref) {
      const text = content.files?.[`${path}@${ref}`];
      if (text === undefined) throw new SourceUnavailable(`GitHub has no ${path} at ${ref} (404)`);
      const blob = Buffer.from(text);
      const sha = createHash("sha1").update(`blob ${blob.length}\0`).update(blob).digest("hex");
      return { content: blob, sha };
    },
  };
}

function requestOf(fixture: AcceptanceFixture): ReviewRequest {
  const { repository, pullRequest } = fixture;
  const url = `https://github.invalid/${repository.fullName}`;
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `acceptance:${fixture.attemptId}`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: fixture.attemptId,
      installationId: 1,
      receivedAt: new Date().toISOString(),
    },
    repository: { ...repository, url },
    pullRequest: {
      number: pullRequest.number,
      url: `${url}/pull/${pullRequest.number}`,
      head: { sha: pullRequest.headSha, ref: "fixture", repositoryFullName: repository.fullName },
      base: { sha: pullRequest.baseSha, ref: pullRequest.baseRef },
      fromFork: false,
      checkoutRef: `refs/pull/${pullRequest.number}/head`,
    },
    requirements: fixture.requirements ?? [],
  };
}

export async function acceptanceReview(fixture: AcceptanceFixture): Promise<unknown> {
  const bundlePath = `/tmp/${fixture.attemptId}.bundle`;
  writeFileSync(bundlePath, Buffer.from(fixture.bundle, "base64"));
  const source: RepositorySource = {
    remote: async () => ({ url: bundlePath, allowFile: true }),
    ci: async () => ({ ci: null, unavailable: "A synthetic acceptance fixture has no CI." }),
    github: fixtureGitHub(fixture),
  };
  const request = requestOf(fixture);
  const workspace = repositoryWorkspace(process.env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR);
  const signal = AbortSignal.timeout(15 * 60_000);
  if (fixture.prepareOnly) {
    const snapshot = await workspace.prepare({
      attemptId: fixture.attemptId,
      request,
      source,
      signal,
    });
    return { prepared: { attemptId: snapshot.attemptId, headSha: snapshot.headSha } };
  }
  const analysis = generalReviewAnalysis({
    sessions: eveSessions({
      baseUrl: `http://127.0.0.1:${process.env.PORT ?? "3000"}`,
      keyFile: process.env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey,
    }),
    workspace,
    sourceFor: () => source,
  });
  const recorded: string[] = [];
  try {
    const result = await analysis({
      request,
      taskId: "acceptance",
      attemptId: fixture.attemptId,
      signal,
      recordSession: (sessionId) => recorded.push(sessionId),
    });
    const report = parseReviewReport({
      schema: REVIEW_REPORT_SCHEMA,
      binding: {
        taskId: "acceptance",
        attemptId: fixture.attemptId,
        requestId: request.requestId,
        repository: fixture.repository,
        pullRequest: {
          number: fixture.pullRequest.number,
          headSha: fixture.pullRequest.headSha,
          baseSha: fixture.pullRequest.baseSha,
        },
      },
      ...result,
    });
    return { report, recorded };
  } catch (error) {
    const failure = error as { name?: string; message?: string; kind?: string };
    return {
      error: {
        name: failure.name,
        kind: failure.kind,
        message: String(failure.message).slice(0, 500),
      },
      recorded,
    };
  }
}
