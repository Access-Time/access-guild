import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RequirementReference, ReviewRequest } from "@access-guild/contracts";
import type { RequirementSource } from "@access-guild/contracts/review-report";
import { type PublicPageFetch, SourceUnavailable } from "./public-page.ts";
import type { GitHubReader } from "./repository-workspace.ts";

/** Characters of one source the reviewer keeps: one read of the requirement tool. Longer is truncated. */
export const MAX_SOURCE_CHARS = 40_000;

/** A requirement source as retrieved for an attempt: its report record and, when read, its text. */
export type RetrievedSource = Pick<
  RequirementSource,
  "id" | "kind" | "url" | "status" | "detail" | "version"
> & { text?: string };

/** The PR's description at review time: what the author says the change delivers. Data, not instructions. */
export type RetrievedDescription =
  | { status: "retrieved"; title: string; text: string; updatedAt: string; sha256: string }
  | { status: "unavailable"; detail: string };

export interface RetrievedRequirements {
  sources: RetrievedSource[];
  /** Read only when some source was retrieved: the Spec pass needs the PR's stated scope. */
  description?: RetrievedDescription;
}

/** Hosts of private services that need a configured integration; their links are never fetched. */
const PRIVATE_SERVICES: [RegExp, string][] = [
  [/(^|\.)notion\.(so|site)$/, "Notion"],
  [/^(docs|drive)\.google\.com$/, "Google Docs/Drive"],
  [/\.atlassian\.net$/, "Atlassian (Jira/Confluence)"],
  [/(^|\.)linear\.app$/, "Linear"],
  [/(^|\.)asana\.com$/, "Asana"],
  [/(^|\.)figma\.com$/, "Figma"],
  [/\.sharepoint\.com$/, "SharePoint"],
  [/(^|\.)(dropbox|box)\.com$/, "Dropbox/Box"],
  [
    /(^|\.)(coda\.io|quip\.com|airtable\.com|miro\.com|clickup\.com|monday\.com|slack\.com)$/,
    "a private workspace service",
  ],
];

type Location =
  | { kind: "issue"; number: number }
  | { kind: "file"; candidates: { ref: string; path: string }[] }
  | { kind: "page"; url: string }
  | { kind: "unavailable"; reason: string };

/** The ref/path splits a GitHub file URL allows, shortest ref first (branch names may contain slashes). */
function fileAt(segments: string[]): Location | null {
  const candidates = [];
  for (let i = 1; i < Math.min(segments.length, 4); i++) {
    candidates.push({ ref: segments.slice(0, i).join("/"), path: segments.slice(i).join("/") });
  }
  return candidates.length > 0 ? { kind: "file", candidates } : null;
}

/**
 * Where a referenced requirement lives and how the reviewer may read it: GitHub content only in
 * the repository the access covers, private services never without an integration, anything else
 * as a public page.
 */
function locate(reference: RequirementReference, repository: string | undefined): Location {
  const outside = (name: string) => ({
    kind: "unavailable" as const,
    reason: `${name} is outside the repository access grant${repository ? ` (it covers ${repository} only)` : ""}, so it was not read`,
  });
  const same = (name: string) =>
    repository !== undefined && name.toLowerCase() === repository.toLowerCase();
  if (reference.kind === "issue") {
    return same(reference.repository)
      ? { kind: "issue", number: reference.number }
      : outside(`${reference.repository}#${reference.number}`);
  }
  let url: URL;
  try {
    url = new URL(reference.url);
  } catch {
    return { kind: "unavailable", reason: "not a valid URL" };
  }
  const host = url.hostname.toLowerCase();
  const service = PRIVATE_SERVICES.find(([pattern]) => pattern.test(host));
  if (service) {
    return {
      kind: "unavailable",
      reason: `${service[1]} needs an integration this reviewer does not have, so the link was not read`,
    };
  }
  const githubHost =
    host === "github.com" ||
    host.endsWith(".github.com") ||
    host.endsWith(".githubusercontent.com");
  if (!githubHost) return { kind: "page", url: url.href };
  // Only GitHub paths are decoded: they name repository content. A public page keeps its URL as is.
  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return {
      kind: "unavailable",
      reason: "the GitHub link's path has malformed percent-encoding, so it names no content",
    };
  }
  if (host === "github.com" || host === "www.github.com") {
    const [owner, name, type, ...rest] = segments;
    const full = `${owner ?? ""}/${name ?? ""}`;
    if (!owner || !name)
      return { kind: "unavailable", reason: "GitHub link names no repository content" };
    if (!same(full)) return outside(full);
    if ((type === "issues" || type === "pull") && /^\d+$/.test(rest[0] ?? "")) {
      return { kind: "issue", number: Number(rest[0]) };
    }
    if (type === "blob" || type === "raw") {
      const file = fileAt(rest);
      if (file) return file;
    }
    return {
      kind: "unavailable",
      reason: `GitHub ${type ?? "repository"} links are not read: only issues, pull requests and files are`,
    };
  }
  if (host === "raw.githubusercontent.com") {
    const [owner, name, ...rest] = segments;
    const full = `${owner ?? ""}/${name ?? ""}`;
    if (!same(full)) return outside(full);
    return fileAt(rest) ?? { kind: "unavailable", reason: "GitHub link names no file" };
  }
  return {
    kind: "unavailable",
    reason:
      "GitHub content is read only through the repository access grant, and this resource is not one it reads",
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > MAX_SOURCE_CHARS
    ? { text: text.slice(0, MAX_SOURCE_CHARS), truncated: true }
    : { text, truncated: false };
}

/** One retry for a transient failure, then the reason is disclosed. */
async function patiently<T>(
  read: () => Promise<T>,
  label: string,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof SourceUnavailable || signal.aborted) throw error;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      return await read();
    } catch (again) {
      if (again instanceof SourceUnavailable) throw again;
      throw new SourceUnavailable(
        `${label} did not answer (${(again as Error).message.slice(0, 200)})`,
      );
    }
  }
}

export interface RetrieveInput {
  request: ReviewRequest;
  /** GitHub content of the task's repository, through the repository access grant. */
  github?: GitHubReader;
  fetchPage: PublicPageFetch;
  signal: AbortSignal;
  now?: () => Date;
}

/**
 * Retrieves the requirement sources a review request references, as trusted reviewer code before
 * any review session: issues and files of the reviewed repository through its access grant, public
 * pages through the bounded page fetch, nothing else. Each source keeps the exact text read and
 * its version; one that cannot be read records why, and nothing stands in for its content. The
 * PR's description is read too when a source was, for the scope the author states.
 */
export async function retrieveRequirements(input: RetrieveInput): Promise<RetrievedRequirements> {
  const { request, github, fetchPage, signal } = input;
  const now = input.now ?? (() => new Date());
  const sources: RetrievedSource[] = [];
  for (const [index, reference] of request.requirements.entries()) {
    const base = { id: `R${index + 1}`, kind: reference.kind, url: reference.url };
    const location = locate(reference, github?.repository);
    try {
      if (location.kind === "unavailable") throw new SourceUnavailable(location.reason);
      let read: {
        text: string;
        truncated: boolean;
        title?: string;
        revision?: string;
        resolvedUrl?: string;
      };
      if (location.kind === "page") {
        const page = await fetchPage(location.url, signal);
        const kept = bounded(page.text);
        read = {
          text: kept.text,
          truncated: kept.truncated || page.truncated,
          ...(page.title ? { title: page.title } : {}),
          ...(page.revision ? { revision: page.revision } : {}),
          ...(page.url !== location.url ? { resolvedUrl: page.url } : {}),
        };
      } else {
        if (!github) {
          throw new SourceUnavailable("no GitHub access is configured for requirement sources");
        }
        if (location.kind === "issue") {
          const issue = await patiently(() => github.issue(location.number), "GitHub", signal);
          const whole = [
            `# ${issue.title}`,
            "",
            `State: ${issue.state}`,
            "",
            issue.body,
            ...(issue.comments.length > 0
              ? [
                  "",
                  "## Comments",
                  ...issue.comments.flatMap((c) => [
                    "",
                    `### ${c.author} at ${c.createdAt}`,
                    c.body,
                  ]),
                ]
              : []),
          ].join("\n");
          const kept = bounded(whole);
          const count = issue.comments.length;
          read = {
            ...kept,
            title: issue.title.slice(0, 300),
            revision: `issue ${issue.state}, updated ${issue.updatedAt}, ${count} comment${count === 1 ? "" : "s"} read`,
          };
        } else {
          let file: { content: Buffer; sha: string; path: string; ref: string } | undefined;
          let lastFailure: unknown;
          for (const { ref, path } of location.candidates) {
            try {
              const found = await patiently(() => github.file(path, ref), "GitHub", signal);
              file = { ...found, path, ref };
              break;
            } catch (error) {
              lastFailure = error;
            }
          }
          if (!file) throw lastFailure;
          if (file.content.subarray(0, 8000).includes(0)) {
            throw new SourceUnavailable(`${file.path} is binary, not a text requirement`);
          }
          read = {
            ...bounded(file.content.toString("utf8")),
            title: file.path.slice(0, 300),
            revision: `blob ${file.sha} of ${file.path} at ${file.ref}`.slice(0, 300),
          };
        }
      }
      sources.push({
        ...base,
        status: "retrieved",
        text: read.text,
        version: {
          retrievedAt: now().toISOString(),
          sha256: sha256(read.text),
          bytes: Buffer.byteLength(read.text),
          truncated: read.truncated,
          ...(read.revision ? { revision: read.revision } : {}),
          ...(read.title ? { title: read.title } : {}),
          ...(read.resolvedUrl ? { resolvedUrl: read.resolvedUrl.slice(0, 500) } : {}),
        },
      });
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) throw error;
      sources.push({ ...base, status: "inaccessible", detail: error.message.slice(0, 1000) });
    }
  }
  if (!sources.some((source) => source.status === "retrieved")) return { sources };
  let description: RetrievedDescription;
  try {
    if (!github) throw new SourceUnavailable("no GitHub access is configured");
    const pull = await patiently(
      () => github.pullRequest(request.pullRequest.number),
      "GitHub",
      signal,
    );
    const text = bounded(`# ${pull.title}\n\n${pull.body}`).text;
    description = {
      status: "retrieved",
      title: pull.title,
      text,
      updatedAt: pull.updatedAt,
      sha256: sha256(text),
    };
  } catch (error) {
    if (!(error instanceof SourceUnavailable)) throw error;
    description = { status: "unavailable", detail: error.message.slice(0, 1000) };
  }
  return { sources, description };
}

/** An attempt's retrieved requirements, kept beside its snapshot so a resumed attempt reads the same versions. */
export function requirementStore(root: string) {
  const dir = join(root, "attempts");
  const file = (attemptId: string) => join(dir, `${attemptId}.requirements.json`);
  const valid = (attemptId: string | null | undefined): attemptId is string =>
    Boolean(attemptId && /^[A-Za-z0-9._:-]{1,128}$/.test(attemptId));
  return {
    async save(attemptId: string, retrieved: RetrievedRequirements): Promise<void> {
      if (!valid(attemptId)) throw new Error("invalid attempt id");
      await mkdir(dir, { recursive: true });
      const temporary = `${file(attemptId)}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(retrieved), { mode: 0o600 });
      await rename(temporary, file(attemptId));
    },
    async load(attemptId: string | null | undefined): Promise<RetrievedRequirements | null> {
      if (!valid(attemptId)) return null;
      try {
        return JSON.parse(await readFile(file(attemptId), "utf8")) as RetrievedRequirements;
      } catch {
        return null;
      }
    },
  };
}
