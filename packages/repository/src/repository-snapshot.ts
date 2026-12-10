import { git } from "./snapshot/git.ts";

export interface CiEvidence {
  source: string;
  summary: string;
  checks: { name: string; status: string; conclusion: string | null }[];
}

export interface RepositorySnapshot {
  attemptId: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number };
  gitDir: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  mergeBase: string;
  ci: CiEvidence | null;
  ciUnavailable?: string;
}

export type Side = "head" | "base";

export class SnapshotInputRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotInputRefused";
  }
}

export const MAX_CHUNK = 40_000;
const MAX_LINES = 800;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 200;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const SOURCE_EXTENSION =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|scala|sh|bash|sql|vue|svelte|ex|exs|erl|clj|dart|lua|r|m|mm|pl|yaml|yml|toml|json|tf|gradle)$/i;
const LOCKFILE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|mix\.lock|pubspec\.lock|flake\.lock)$/;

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
  /** Bytes of the head version, or of the base version for a deleted file; null for a binary file. */
  bytes: number | null;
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
): Promise<Pick<ChangedFile, "bytes" | "readability" | "reason">> {
  if (binary) {
    return SOURCE_EXTENSION.test(path)
      ? { bytes: null, readability: "unreadable", reason: "code that git reads as binary" }
      : { bytes: null, readability: "not-material", reason: "binary asset" };
  }
  const deleted = status === "deleted";
  const commit = deleted ? snapshot.mergeBase : snapshot.headSha;
  const bytes = Number(
    (await git(["cat-file", "-s", `${commit}:${path}`], { gitDir: snapshot.gitDir })).stdout
      .toString()
      .trim(),
  );
  if (LOCKFILE.test(path)) {
    return { bytes, readability: "not-material", reason: "generated dependency lockfile" };
  }
  if (!deleted && bytes > MAX_FILE_BYTES) {
    return { bytes, readability: "unreadable", reason: `${bytes} bytes, over the read limit` };
  }
  return { bytes, readability: "material" };
}

export interface ContentRead {
  path: string;
  content: string;
  offset: number;
  nextOffset: number | null;
  complete: boolean;
}

export async function fileDiff(
  snapshot: RepositorySnapshot,
  input: { path: string; offset?: number | undefined },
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
  complete: boolean;
  content: string;
  kind: "file" | "symlink" | "submodule";
}

export async function readFile(
  snapshot: RepositorySnapshot,
  input: {
    path: string;
    side?: Side | undefined;
    startLine?: number | undefined;
    endLine?: number | undefined;
  },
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

export async function listDirectory(
  snapshot: RepositorySnapshot,
  input: { path?: string | undefined; side?: Side | undefined },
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

export async function search(
  snapshot: RepositorySnapshot,
  input: {
    pattern: string;
    side?: Side | undefined;
    path?: string | undefined;
    regex?: boolean | undefined;
  },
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
