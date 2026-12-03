import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewRequest } from "@access-guild/contracts";
import { SourceUnavailable } from "@access-guild/repository-snapshot/public-page";
import type { GitHubReader, RepositorySource } from "@access-guild/repository-snapshot/workspace";
import { z } from "zod";

/**
 * The bridge's request ids: a PR head's automatic review, or its retry after a failed review.
 * Only these are staged: `pnpm factory board-verify` has the deployed bridge admit its review
 * tasks.
 */
const BRIDGE_REQUEST =
  /^github:\d{1,20}:pr:\d{1,10}:head:[0-9a-f]{40}:automatic(?::retry-\d{1,6})?$/;

/**
 * The reviewer setting that lets staged acceptance fixtures serve review tasks. It is off unless
 * set to exactly `on`: then the operator turned it on for `pnpm factory board-verify`.
 */
export const ACCEPTANCE_FIXTURES_SETTING = "REVIEW_ACCEPTANCE_FIXTURES";

/** Whether staged acceptance fixtures may serve review tasks in this reviewer. */
export function acceptanceFixturesEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[ACCEPTANCE_FIXTURES_SETTING] === "on";
}

/** A fixture repository's GitHub content, standing in for what a repository access grant reads. */
export interface FixtureGitHubContent {
  issues?: Record<string, { title: string; body: string; state?: string | undefined }> | undefined;
  /** Files by `path@ref`. */
  files?: Record<string, string> | undefined;
  pullRequest?: { title: string; body: string } | undefined;
}

/** A synthetic repository and PR an operator acceptance run stages for one of its review tasks. */
export interface StagedFixture {
  requestId: string;
  /** Base64 git bundle holding `refs/heads/<baseRef>` and `refs/pull/<number>/head`. */
  bundle: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number; baseRef: string; baseSha: string; headSha: string };
  github?: FixtureGitHubContent;
}

/** A staged record as `stage` wrote it; anything else is never served. */
const stagedRecord = z.object({
  requestId: z.string(),
  repository: z.object({ id: z.number(), fullName: z.string() }),
  pullRequest: z.object({
    number: z.number(),
    baseRef: z.string(),
    baseSha: z.string(),
    headSha: z.string(),
  }),
  github: z
    .object({
      issues: z
        .record(
          z.string(),
          z.object({ title: z.string(), body: z.string(), state: z.string().optional() }),
        )
        .optional(),
      files: z.record(z.string(), z.string()).optional(),
      pullRequest: z.object({ title: z.string(), body: z.string() }).optional(),
    })
    .optional(),
});

const FIXTURE_TIME = "2026-11-24T00:00:00Z";

/** The fixture's GitHub content behind the same reader the bridge's grant provides. */
export function fixtureGitHub(
  repository: string,
  content: FixtureGitHubContent = {},
): GitHubReader {
  return {
    repository,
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

/** A fixture repository read from a local git bundle, with its GitHub content and no CI. */
export function fixtureSource(
  bundlePath: string,
  repository: string,
  github?: FixtureGitHubContent,
): RepositorySource {
  return {
    remote: async () => ({ url: bundlePath, allowFile: true }),
    ci: async () => ({ ci: null, unavailable: "A synthetic acceptance fixture has no CI." }),
    github: fixtureGitHub(repository, github),
  };
}

/**
 * Fixtures `pnpm factory board-verify` stages in the reviewer's workspace volume, so the review
 * tasks the deployed bridge admits for its run get real analysis of a known snapshot without
 * reading the acceptance repository through the bridge. A staged fixture serves exactly one
 * request: the bridge's request id it was staged for, with the same repository, PR and pinned
 * commits. Every other request is served through the bridge's repository access. Only the
 * operator stages fixtures (through `docker compose exec`); the model's tools cannot write, and
 * nothing is staged outside an acceptance run. The reviewer reads staged fixtures only while
 * `REVIEW_ACCEPTANCE_FIXTURES=on` (see `acceptanceFixturesEnabled`).
 */
export function acceptanceFixtures(root: string) {
  const dir = join(root, "acceptance-fixtures");
  const name = (requestId: string) =>
    join(dir, createHash("sha256").update(requestId).digest("hex"));

  return {
    async stage(fixture: StagedFixture): Promise<void> {
      if (!BRIDGE_REQUEST.test(fixture.requestId)) {
        throw new Error("only bridge review requests can be staged");
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const base = name(fixture.requestId);
      const { bundle, ...record } = fixture;
      for (const [file, contents] of [
        [`${base}.bundle`, Buffer.from(bundle, "base64")],
        [`${base}.json`, JSON.stringify(record)],
      ] as const) {
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(temporary, contents, { mode: 0o600 });
        await rename(temporary, file);
      }
    },

    /** Removes every staged fixture. */
    async clear(): Promise<void> {
      await rm(dir, { recursive: true, force: true });
    },

    /** The staged fixture serving `request`, or null: then the bridge serves it. */
    sourceFor(request: ReviewRequest): RepositorySource | null {
      if (!BRIDGE_REQUEST.test(request.requestId)) return null;
      const base = name(request.requestId);
      let staged: z.infer<typeof stagedRecord>;
      try {
        staged = stagedRecord.parse(JSON.parse(readFileSync(`${base}.json`, "utf8")));
      } catch {
        // Nothing staged, or not a fixture record: the bridge serves the request.
        return null;
      }
      const { repository, pullRequest } = request;
      const same =
        staged.requestId === request.requestId &&
        staged.repository.id === repository.id &&
        staged.repository.fullName === repository.fullName &&
        staged.pullRequest.number === pullRequest.number &&
        staged.pullRequest.baseRef === pullRequest.base.ref &&
        staged.pullRequest.baseSha === pullRequest.base.sha &&
        staged.pullRequest.headSha === pullRequest.head.sha &&
        pullRequest.checkoutRef === `refs/pull/${pullRequest.number}/head`;
      return same ? fixtureSource(`${base}.bundle`, repository.fullName, staged.github) : null;
    },
  };
}
