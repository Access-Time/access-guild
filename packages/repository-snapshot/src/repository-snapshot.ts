import { git } from "./git.ts";

/** Existing CI results for the head commit, read by trusted code; the agent ran none of it. */
export interface CiEvidence {
  source: string;
  summary: string;
  checks: { name: string; status: string; conclusion: string | null }[];
}

/**
 * One attempt's pinned repository snapshot: commits by SHA in the repository cache. Every read goes
 * through git's object store at these commits, so nothing is checked out or executed, a later
 * fetch cannot change what the attempt sees, and a symlink is read as its target's name, never
 * followed.
 */
export interface RepositorySnapshot {
  /** The attempt the snapshot is bound to: its key in the snapshot store. */
  attemptId: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number };
  gitDir: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  /** Where the PR's branch left the target branch; diffs run from here to the head. */
  mergeBase: string;
  /** Null when no CI results could be read. */
  ci: CiEvidence | null;
  /** Why CI results are missing, when they are. */
  ciUnavailable?: string;
}

export type Side = "head" | "base";

/** A tool input refused before any git call: the path is not a plain path inside the snapshot. */
export class SnapshotInputRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotInputRefused";
  }
}

/** Characters of content one read returns at most; more is paged. */
export const MAX_CHUNK = 40_000;
const MAX_LINES = 800;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 200;
/** A changed file larger than this is not read: it is reported as unreadable. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const SOURCE_EXTENSION =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|scala|sh|bash|sql|vue|svelte|ex|exs|erl|clj|dart|lua|r|m|mm|pl|yaml|yml|toml|json|tf|gradle)$/i;
const LOCKFILE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|mix\.lock|pubspec\.lock|flake\.lock)$/;

/** Validates a path from the model: relative, normalized, inside the repository, no tricks. */
export function snapshotPath(value: string, { allowRoot = false } = {}): string {
  const path = value.trim().replace(/\/+$/, "");
  if (allowRoot && (path === "" || path === ".")) return "";
  if (!path || path.length > 500) throw new SnapshotInputRefused("path must be 1-500 characters");
  const controlCharacter = [...path].some((character) => character.charCodeAt(0) < 0x20);
  if (controlCharacter || path.includes("\\")) {
    throw new SnapshotInputRefused("path contains control characters or backslashes");
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw new SnapshotInputRefused("path must be relative to the repository root");
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment === "")) {
    throw new SnapshotInputRefused("path must not contain '.', '..' or empty segments");
  }
  if (segments[0]?.toLowerCase() === ".git") {
    throw new SnapshotInputRefused("repository metadata is not part of the snapshot");
  }
  return path;
}

const commitOf = (snapshot: RepositorySnapshot, side: Side) =>
  side === "head" ? snapshot.headSha : snapshot.baseSha;

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";
  oldPath?: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /**
   * Whether the file is code or rules the review must read in full (`material`), cannot read
   * (`unreadable`: binary code or over the size limit), or is generated or non-code
   * (`not-material`: lockfiles, binary assets).
   */
  readability: "material" | "unreadable" | "not-material";
  reason?: string;
}

const STATUS: Record<string, ChangedFile["status"]> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
};

/** The PR's changed files, from the merge base to the head, with sizes and readability. */
export async function changedFiles(snapshot: RepositorySnapshot): Promise<ChangedFile[]> {
  const range = [snapshot.mergeBase, snapshot.headSha];
  const [names, numbers] = await Promise.all([
    git(["diff", "--no-ext-diff", "--name-status", "-z", "-M", ...range], {
      gitDir: snapshot.gitDir,
    }),
    git(["diff", "--no-ext-diff", "--numstat", "-z", "-M", ...range], { gitDir: snapshot.gitDir }),
  ]);
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  const numberFields = numbers.stdout.toString("utf8").split("\0");
  for (let i = 0; i < numberFields.length; i++) {
    const field = numberFields[i] ?? "";
    if (!field) continue;
    const [added = "", deleted = "", path = ""] = field.split("\t");
    let target = path;
    if (!path) {
      // A rename: the old and new paths follow as their own fields.
      i += 2;
      target = numberFields[i] ?? "";
    }
    counts.set(target, {
      additions: added === "-" ? null : Number(added),
      deletions: deleted === "-" ? null : Number(deleted),
    });
  }
  const files: ChangedFile[] = [];
  const nameFields = names.stdout.toString("utf8").split("\0");
  for (let i = 0; i < nameFields.length; i++) {
    const code = nameFields[i];
    if (!code) continue;
    const status = STATUS[code[0] ?? ""] ?? "modified";
    let oldPath: string | undefined;
    let path = nameFields[++i] ?? "";
    if (status === "renamed" || status === "copied") {
      oldPath = path;
      path = nameFields[++i] ?? "";
    }
    const count = counts.get(path) ?? { additions: null, deletions: null };
    const binary = count.additions === null;
    files.push({
      path,
      status,
      ...(oldPath ? { oldPath } : {}),
      ...count,
      binary,
      ...(await readability(snapshot, path, status, binary)),
    });
  }
  return files;
}

async function readability(
  snapshot: RepositorySnapshot,
  path: string,
  status: ChangedFile["status"],
  binary: boolean,
): Promise<Pick<ChangedFile, "readability" | "reason">> {
  if (LOCKFILE.test(path)) {
    return { readability: "not-material", reason: "generated dependency lockfile" };
  }
  if (binary) {
    return SOURCE_EXTENSION.test(path)
      ? { readability: "unreadable", reason: "code that git reads as binary" }
      : { readability: "not-material", reason: "binary asset" };
  }
  if (status !== "deleted") {
    const size = Number(
      (
        await git(["cat-file", "-s", `${snapshot.headSha}:${path}`], { gitDir: snapshot.gitDir })
      ).stdout
        .toString()
        .trim(),
    );
    if (size > MAX_FILE_BYTES) {
      return { readability: "unreadable", reason: `${size} bytes, over the read limit` };
    }
  }
  return { readability: "material" };
}

export interface ContentRead {
  path: string;
  content: string;
  offset: number;
  /** Where the next read continues, or null when this read reached the end. */
  nextOffset: number | null;
  /** True when this read alone covered everything there is (no paging needed). */
  complete: boolean;
}

/** One file's diff from the merge base to the head, paged by character offset. */
export async function fileDiff(
  snapshot: RepositorySnapshot,
  input: { path: string; offset?: number },
): Promise<ContentRead & { endsAt: number }> {
  const path = snapshotPath(input.path);
  const { stdout, truncated } = await git(
    [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      snapshot.mergeBase,
      snapshot.headSha,
      "--",
      path,
    ],
    { gitDir: snapshot.gitDir, maxBytes: 16 * 1024 * 1024 },
  );
  if (truncated) {
    throw new SnapshotInputRefused(
      `${path} diff exceeds the read limit and cannot be fully inspected`,
    );
  }
  const whole = stdout.toString("utf8");
  if (!whole) throw new SnapshotInputRefused(`${path} is not changed by this pull request`);
  return { ...page(path, whole, input.offset ?? 0), endsAt: whole.length };
}

function page(path: string, whole: string, offset: number): ContentRead {
  const start = Math.max(0, Math.min(offset, whole.length));
  const end = Math.min(whole.length, start + MAX_CHUNK);
  return {
    path,
    content: whole.slice(start, end),
    offset: start,
    nextOffset: end < whole.length ? end : null,
    complete: start === 0 && end === whole.length,
  };
}

interface TreeEntry {
  mode: string;
  type: string;
  path: string;
}

async function entryOf(snapshot: RepositorySnapshot, side: Side, path: string): Promise<TreeEntry> {
  const { stdout } = await git(["ls-tree", "-z", commitOf(snapshot, side), "--", path], {
    gitDir: snapshot.gitDir,
  });
  const [meta = "", name = ""] = stdout.toString("utf8").split("\0")[0]?.split("\t") ?? [];
  const [mode = "", type = ""] = meta.split(" ");
  if (!name || name !== path) {
    throw new SnapshotInputRefused(`${path} does not exist at the ${side} commit`);
  }
  return { mode, type, path: name };
}

export interface FileRead {
  path: string;
  side: Side;
  commit: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** True when this read returned the whole file. */
  complete: boolean;
  content: string;
  kind: "file" | "symlink" | "submodule";
}

/**
 * Reads lines of a file at the head or base commit. A symlink answers with its target's name and
 * a submodule with its commit; neither is followed.
 */
export async function readFile(
  snapshot: RepositorySnapshot,
  input: { path: string; side?: Side; startLine?: number; endLine?: number },
): Promise<FileRead> {
  const path = snapshotPath(input.path);
  const side = input.side ?? "head";
  const commit = commitOf(snapshot, side);
  const entry = await entryOf(snapshot, side, path);
  const base = { path, side, commit };
  if (entry.type === "tree") throw new SnapshotInputRefused(`${path} is a directory`);
  if (entry.type === "commit") {
    return {
      ...base,
      kind: "submodule",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      complete: true,
      content: "(git submodule; its content is not part of this snapshot)",
    };
  }
  const size = Number(
    (await git(["cat-file", "-s", `${commit}:${path}`], { gitDir: snapshot.gitDir })).stdout
      .toString()
      .trim(),
  );
  if (size > MAX_FILE_BYTES) {
    throw new SnapshotInputRefused(`${path} is ${size} bytes, over the read limit`);
  }
  const { stdout } = await git(["cat-file", "blob", `${commit}:${path}`], {
    gitDir: snapshot.gitDir,
  });
  if (entry.mode === "120000") {
    return {
      ...base,
      kind: "symlink",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      complete: true,
      content: `(symlink to ${stdout.toString("utf8")}; not followed)`,
    };
  }
  if (stdout.subarray(0, 8000).includes(0)) {
    throw new SnapshotInputRefused(`${path} is binary and cannot be read as text`);
  }
  const lines = stdout.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const totalLines = lines.length;
  const startLine = Math.max(1, Math.trunc(input.startLine ?? 1));
  let endLine = Math.min(
    totalLines,
    Math.trunc(input.endLine ?? totalLines),
    startLine + MAX_LINES - 1,
  );
  let content = lines.slice(startLine - 1, endLine).join("\n");
  if (content.length > MAX_CHUNK) {
    // Long lines: return whole lines up to the character limit.
    let length = 0;
    let line = startLine - 1;
    while (
      line < endLine &&
      length + (line > startLine - 1 ? 1 : 0) + (lines[line]?.length ?? 0) <= MAX_CHUNK
    ) {
      length += (line > startLine - 1 ? 1 : 0) + (lines[line]?.length ?? 0);
      line++;
    }
    if (line === startLine - 1) {
      throw new SnapshotInputRefused(
        `${path} line ${startLine} exceeds the read limit and cannot be fully inspected`,
      );
    }
    endLine = line;
    content = lines.slice(startLine - 1, endLine).join("\n");
  }
  return {
    ...base,
    kind: "file",
    startLine: totalLines === 0 ? 0 : startLine,
    endLine,
    totalLines,
    complete: startLine === 1 && endLine >= totalLines,
    content,
  };
}

/** Lines of a file version, for checking finding locations; null when it does not exist. */
export async function lineCount(
  snapshot: RepositorySnapshot,
  side: Side,
  path: string,
): Promise<number | null> {
  try {
    const { stdout } = await git(["cat-file", "blob", `${commitOf(snapshot, side)}:${path}`], {
      gitDir: snapshot.gitDir,
    });
    const lines = stdout.toString("utf8").split("\n");
    return lines.at(-1) === "" ? lines.length - 1 : lines.length;
  } catch {
    return null;
  }
}

/** One directory's entries at the head or base commit. */
export async function listDirectory(
  snapshot: RepositorySnapshot,
  input: { path?: string; side?: Side },
): Promise<{
  path: string;
  side: Side;
  entries: { name: string; type: string }[];
  truncated: boolean;
}> {
  const path = snapshotPath(input.path ?? "", { allowRoot: true });
  const side = input.side ?? "head";
  if (path) {
    const entry = await entryOf(snapshot, side, path);
    if (entry.type !== "tree") throw new SnapshotInputRefused(`${path} is not a directory`);
  }
  const { stdout } = await git(
    ["ls-tree", "-z", commitOf(snapshot, side), "--", path ? `${path}/` : "."],
    { gitDir: snapshot.gitDir },
  );
  const entries = stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", name = ""] = line.split("\t");
      const type = meta.split(" ")[1] ?? "";
      const mode = meta.split(" ")[0] ?? "";
      return {
        name: name.slice(path ? path.length + 1 : 0),
        type:
          mode === "120000"
            ? "symlink"
            : type === "tree"
              ? "directory"
              : type === "commit"
                ? "submodule"
                : "file",
      };
    });
  return {
    path,
    side,
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES,
  };
}

/** Searches text files at the head or base commit for a literal string or regular expression. */
export async function search(
  snapshot: RepositorySnapshot,
  input: { pattern: string; side?: Side; path?: string; regex?: boolean },
): Promise<{
  pattern: string;
  side: Side;
  matches: { path: string; line: number; text: string }[];
  truncated: boolean;
}> {
  if (!input.pattern || input.pattern.length > 200 || input.pattern.includes("\0")) {
    throw new SnapshotInputRefused("pattern must be 1-200 characters");
  }
  const side = input.side ?? "head";
  const scope = snapshotPath(input.path ?? "", { allowRoot: true });
  const commit = commitOf(snapshot, side);
  const { stdout, truncated } = await git(
    [
      "grep",
      "-z",
      "-n",
      "-I",
      "--no-color",
      "--full-name",
      input.regex ? "-E" : "-F",
      "-e",
      input.pattern,
      commit,
      "--",
      ...(scope ? [scope] : []),
    ],
    { gitDir: snapshot.gitDir, okExitCodes: [1], maxBytes: 256 * 1024, timeoutMs: 20_000 },
  );
  const matches: { path: string; line: number; text: string }[] = [];
  for (const record of stdout.toString("utf8").split("\n")) {
    // `<commit>:<path>\0<line>\0<text>`
    const [where = "", line = "", ...text] = record.split("\0");
    if (!where || !line) continue;
    matches.push({
      path: where.slice(commit.length + 1),
      line: Number(line),
      text: text.join("\0").slice(0, 300),
    });
    if (matches.length >= MAX_MATCHES) break;
  }
  return {
    pattern: input.pattern,
    side,
    matches,
    truncated: truncated || matches.length >= MAX_MATCHES,
  };
}

export interface ProjectRule {
  path: string;
  kind: "agent-guide" | "standards" | "glossary" | "adr";
  /** Where it exists: the target branch's version is the baseline; `head` only means the PR adds it. */
  at: "base" | "head" | "both";
  /** Baseline rules a review must read in full: top-level and scoped to changed paths. ADRs are consulted as relevant. */
  required: boolean;
  /** How the PR changes it, if it does. */
  changedByPr: ChangedFile["status"] | null;
  /** An ADR's status line at the base commit (or head, if added), when it states one. */
  status?: string;
}

const RULE_FILES: [RegExp, ProjectRule["kind"]][] = [
  [/(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$/i, "agent-guide"],
  [/^\.github\/copilot-instructions\.md$/i, "agent-guide"],
  [/(^|\/)\.cursorrules$/i, "agent-guide"],
  [/(^|\/)(CODING_STANDARDS|CONTRIBUTING|STYLEGUIDE|STYLE_GUIDE|CONVENTIONS)\.md$/i, "standards"],
  [/(^|\/)(GLOSSARY|CONTEXT|UBIQUITOUS_LANGUAGE)\.md$/i, "glossary"],
  [/(^|\/)(adr|adrs|decisions|architecture-decisions)\/[^/]+\.md$/i, "adr"],
];
const MAX_RULES = 300;
const ADR_STATUS =
  /^\s*(?:[-*]\s*)?\**status\**\s*[:|]?\s*\**\s*(accepted|proposed|superseded|deprecated|rejected|draft)/im;

async function treePaths(snapshot: RepositorySnapshot, commit: string): Promise<string[]> {
  const { stdout } = await git(["ls-tree", "-r", "-z", "--name-only", commit], {
    gitDir: snapshot.gitDir,
    maxBytes: 32 * 1024 * 1024,
  });
  return stdout.toString("utf8").split("\0").filter(Boolean);
}

const kindOf = (path: string) => RULE_FILES.find(([pattern]) => pattern.test(path))?.[1];

const directoryOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/**
 * The repository's governing project rules: agent guides, coding standards, glossary and ADRs,
 * from the target branch (the baseline the PR is reviewed against) and any the PR adds. A guide is
 * required when it sits at the root or in a directory containing changed files.
 */
export async function projectRules(
  snapshot: RepositorySnapshot,
  changed: ChangedFile[],
): Promise<ProjectRule[]> {
  const [basePaths, headPaths] = await Promise.all([
    treePaths(snapshot, snapshot.baseSha),
    treePaths(snapshot, snapshot.headSha),
  ]);
  const inBase = new Set(basePaths.filter((path) => kindOf(path)));
  const inHead = new Set(headPaths.filter((path) => kindOf(path)));
  const changedStatus = new Map(changed.map((file) => [file.path, file.status]));
  for (const file of changed) if (file.oldPath) changedStatus.set(file.oldPath, file.status);
  const changedDirectories = new Set(changed.map((file) => directoryOf(file.path)));
  const governs = (directory: string) =>
    directory === "" ||
    [...changedDirectories].some((dir) => dir === directory || dir.startsWith(`${directory}/`));
  const rules: ProjectRule[] = [];
  for (const path of [...new Set([...inBase, ...inHead])].sort()) {
    const kind = kindOf(path) as ProjectRule["kind"];
    const at = inBase.has(path) ? (inHead.has(path) ? "both" : "base") : "head";
    const rule: ProjectRule = {
      path,
      kind,
      at,
      required: kind !== "adr" && at !== "head" && governs(directoryOf(path)),
      changedByPr: changedStatus.get(path) ?? null,
    };
    if (kind === "adr") {
      const read = await readFile(snapshot, {
        path,
        side: at === "head" ? "head" : "base",
        endLine: 40,
      }).catch(() => null);
      const status = read?.content.match(ADR_STATUS)?.[1];
      if (status) rule.status = status.toLowerCase();
    }
    rules.push(rule);
    if (rules.length >= MAX_RULES) break;
  }
  return rules;
}
