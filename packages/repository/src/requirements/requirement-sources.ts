import { createHash } from "node:crypto";
import type { RequirementSource } from "@access-guild/contracts/review-report";
import type { RequirementReference } from "@access-guild/contracts/subjects/github-pull-request";
import type { GitHubReader } from "../snapshot/repository-workspace.ts";
import { type PublicPageFetch, SourceUnavailable } from "./public-page.ts";

export const MAX_SOURCE_CHARS = 40_000;

export type RetrievedSource = Pick<
  RequirementSource,
  "id" | "kind" | "url" | "status" | "detail" | "version"
> & { text?: string };

export type RetrievedDescription =
  | { status: "retrieved"; title: string; text: string; updatedAt: string; sha256: string }
  | { status: "unavailable"; detail: string };

export interface RetrievedRequirements {
  sources: RetrievedSource[];
  description?: RetrievedDescription;
}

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

function fileAt(segments: string[]): Location | null {
  const candidates = [];
  for (let i = 1; i < Math.min(segments.length, 4); i++) {
    candidates.push({ ref: segments.slice(0, i).join("/"), path: segments.slice(i).join("/") });
  }
  return candidates.length > 0 ? { kind: "file", candidates } : null;
}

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
      reason: `${service[1]} needs an integration this agent does not have, so the link was not read`,
    };
  }
  const githubHost =
    host === "github.com" ||
    host.endsWith(".github.com") ||
    host.endsWith(".githubusercontent.com");
  if (!githubHost) return { kind: "page", url: url.href };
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
  subject: { requirements: RequirementReference[]; pullRequest: { number: number } };
  github?: GitHubReader;
  fetchPage: PublicPageFetch;
  signal: AbortSignal;
  now?: () => Date;
}

export async function retrieveRequirements(input: RetrieveInput): Promise<RetrievedRequirements> {
  const { subject, github, fetchPage, signal } = input;
  const now = input.now ?? (() => new Date());
  const sources: RetrievedSource[] = [];
  for (const [index, reference] of subject.requirements.entries()) {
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
      () => github.pullRequest(subject.pullRequest.number),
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
