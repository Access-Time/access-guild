import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PULL_REQUEST_AUTHOR,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
} from "../../testing/github-double.ts";
import { appJwtSigner } from "./app-jwt.ts";
import { GitHubApp } from "./github-app.ts";
import { hasWriteAccess, WRITE_ACCESS_TOKEN_PERMISSIONS } from "./write-access.ts";

const INSTALLATION = 5;
const REPOSITORY = "acme/web";
const PULL_REQUEST: PullRequestFixture = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
};

let github: GitHubDouble;

beforeEach(() => {
  github = gitHubDouble();
  github.install(INSTALLATION, [PULL_REQUEST.repositoryId]);
});

async function authorOf(pr: PullRequestFixture) {
  github.addPullRequest(pr);
  const app = new GitHubApp({
    apiUrl: github.url,
    appJwt: appJwtSigner(github.appId, github.privateKey),
    signal: new AbortController().signal,
    fetch: github.fetch,
  });
  const token = await app.installationToken(
    INSTALLATION,
    pr.repositoryId,
    WRITE_ACCESS_TOKEN_PERMISSIONS,
  );
  const { author } = await app.pullRequest(token, REPOSITORY, pr.number);
  const permission = await app.repositoryPermission(token, REPOSITORY, author);
  return { author, permission, writeAccess: hasWriteAccess(permission) };
}

describe("write access of a pull request author", () => {
  it("gives a pull request an author with write access by default", async () => {
    expect(await authorOf(PULL_REQUEST)).toEqual({
      author: DEFAULT_PULL_REQUEST_AUTHOR,
      permission: "write",
      writeAccess: true,
    });
  });

  it.each([
    ["admin", "admin"],
    ["maintain", "write"],
    ["write", "write"],
  ] as const)("counts the %s role as write access", async (role, permission) => {
    expect(await authorOf({ ...PULL_REQUEST, author: { login: "collaborator", role } })).toEqual({
      author: "collaborator",
      permission,
      writeAccess: true,
    });
  });

  it.each([
    ["triage", "read"],
    ["read", "read"],
  ] as const)("does not count the %s role as write access", async (role, permission) => {
    expect(await authorOf({ ...PULL_REQUEST, author: { login: "contributor", role } })).toEqual({
      author: "contributor",
      permission,
      writeAccess: false,
    });
  });

  it("gives a login the repository does not know no write access", async () => {
    expect(await authorOf({ ...PULL_REQUEST, author: { login: "dependabot[bot]" } })).toEqual({
      author: "dependabot[bot]",
      permission: "none",
      writeAccess: false,
    });
  });
});
