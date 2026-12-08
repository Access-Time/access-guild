import type { RequirementReference } from "@access-guild/contracts/subjects/github-pull-request";
import { describe, expect, it } from "vitest";
import type { GitHubReader } from "../snapshot/repository-workspace.ts";
import { type PublicPage, SourceUnavailable } from "./public-page.ts";
import { retrieveRequirements } from "./requirement-sources.ts";

const WINDOW_QUOTE = "Refunds are refused more than 30 days after capture.";

const ISSUE = {
  title: "Refund window",
  body: `## Requirements\n\n1. ${WINDOW_QUOTE}`,
  state: "open",
  updatedAt: "2026-11-20T09:00:00Z",
  comments: [],
};

function githubDouble(overrides: Partial<GitHubReader> = {}): GitHubReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    repository: "acme/web",
    async pullRequest(number) {
      reads.push(`pull ${number}`);
      return { title: "Refund window", body: "Closes #7.", updatedAt: "2026-11-22T09:00:00Z" };
    },
    async issue(number) {
      reads.push(`issue ${number}`);
      if (number !== 7) throw new SourceUnavailable(`GitHub has no such issue ${number}`);
      return ISSUE;
    },
    async file(path, ref) {
      reads.push(`file ${path}@${ref}`);
      throw new SourceUnavailable(`no ${path}`);
    },
    ...overrides,
  };
}

const retrieve = (
  requirements: RequirementReference[],
  github: GitHubReader,
  pages: Record<string, PublicPage | SourceUnavailable> = {},
) => {
  const fetched: string[] = [];
  const result = retrieveRequirements({
    subject: { requirements, pullRequest: { number: 12 } },
    github,
    fetchPage: async (url) => {
      fetched.push(url);
      const page = pages[url];
      if (!page) throw new SourceUnavailable("unreachable (test)");
      if (page instanceof SourceUnavailable) throw page;
      return page;
    },
    signal: AbortSignal.timeout(30_000),
  });
  return { result, fetched };
};

describe("requirement source retrieval", () => {
  it("reads linked GitHub files and issues only through the grant, and no other GitHub content", async () => {
    const github = githubDouble({
      async file(path, ref) {
        github.reads.push(`file ${path}@${ref}`);
        if (ref === "feature/refunds" && path === "docs/specs/refunds.md") {
          return { content: Buffer.from(`# Refunds\n\n${WINDOW_QUOTE}\n`), sha: "c".repeat(40) };
        }
        throw new SourceUnavailable("GitHub has no such content (404)");
      },
    });

    const { sources } = await retrieve(
      [
        {
          kind: "link",
          url: "https://github.com/acme/web/blob/feature/refunds/docs/specs/refunds.md",
        },
        { kind: "link", url: "https://github.com/acme/web/issues/7" },
        { kind: "link", url: "https://github.com/acme/other/blob/main/spec.md" },
        { kind: "link", url: "https://github.com/acme/web/wiki/Refunds" },
      ],
      github,
    ).result;

    const [r1, r2, r3, r4] = sources;
    expect(r1).toMatchObject({ id: "R1", status: "retrieved" });
    expect(r1?.version?.revision).toBe(
      `blob ${"c".repeat(40)} of docs/specs/refunds.md at feature/refunds`,
    );
    expect(r2).toMatchObject({ id: "R2", status: "retrieved", kind: "link" });
    expect(r2?.version?.title).toBe("Refund window");
    expect(r3).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/acme\/other.*outside/),
    });
    expect(r4).toMatchObject({ status: "inaccessible", detail: expect.stringMatching(/wiki/) });
    expect(github.reads).toEqual([
      "file refunds/docs/specs/refunds.md@feature",
      "file docs/specs/refunds.md@feature/refunds",
      "issue 7",
      "pull 12",
    ]);
  });

  it("records why each source it cannot read was not read, and reads no PR description then", async () => {
    const github = githubDouble();

    const { sources, description } = await retrieve(
      [
        {
          kind: "issue",
          repository: "acme/other",
          number: 3,
          url: "https://github.com/acme/other/issues/3",
        },
        { kind: "link", url: "https://www.notion.so/acme/Refund-spec-0123" },
        { kind: "link", url: "https://docs.example.org/gone.md" },
      ],
      github,
      { "https://docs.example.org/gone.md": new SourceUnavailable("answered HTTP 404") },
    ).result;

    expect(sources).toEqual([
      expect.objectContaining({
        id: "R1",
        status: "inaccessible",
        detail: expect.stringMatching(/acme\/other.*outside.*acme\/web/),
      }),
      expect.objectContaining({
        id: "R2",
        status: "inaccessible",
        detail: expect.stringMatching(/Notion.*integration/),
      }),
      expect.objectContaining({ id: "R3", status: "inaccessible", detail: "answered HTTP 404" }),
    ]);
    expect(sources.some((source) => source.version || source.text)).toBe(false);
    expect(description).toBeUndefined();
    expect(github.reads).toEqual([]);
  });

  it("records a GitHub link with malformed percent-encoding as unreadable and still fetches such a public page", async () => {
    const github = githubDouble();
    const rollout = "https://docs.example.org/rollout-100%/plan";

    const { result, fetched } = retrieve(
      [
        { kind: "link", url: "https://github.com/acme/web/blob/main/docs/100%/spec.md" },
        { kind: "link", url: rollout },
      ],
      github,
      { [rollout]: { url: rollout, text: "Roll out to everyone.", bytes: 21, truncated: false } },
    );
    const [r1, r2] = (await result).sources;

    expect(r1).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/percent-encoding/),
    });
    expect(r2).toMatchObject({ status: "retrieved", text: "Roll out to everyone." });
    expect(fetched).toEqual([rollout]);
    expect(github.reads).not.toContainEqual(expect.stringMatching(/^file/));
  });

  it("retries a GitHub read that failed transiently once, then records it as unreadable", async () => {
    let tries = 0;
    const github = githubDouble({
      async issue() {
        tries++;
        throw new Error("GitHub answered 502");
      },
    });

    const { sources } = await retrieve(
      [
        {
          kind: "issue",
          repository: "acme/web",
          number: 7,
          url: "https://github.com/acme/web/issues/7",
        },
      ],
      github,
    ).result;

    expect(tries).toBe(2);
    expect(sources[0]).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/did not answer.*502/),
    });
  });
});
