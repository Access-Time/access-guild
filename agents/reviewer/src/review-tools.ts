import { mkdir, readFile as readText, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  changedFiles,
  fileDiff,
  listDirectory,
  projectRules,
  type ReviewSnapshot,
  readFile,
  type Side,
  search,
} from "./review-snapshot.ts";

/** Where review workspaces live in the reviewer container: repository caches and attempt snapshots. */
export const DEFAULT_WORKSPACE_DIR = "/var/lib/reviewer/repos";

/** The only capabilities the review model gets. Each reads the attempt's pinned snapshot. */
export const REVIEW_TOOL_NAMES = [
  "list_changed_files",
  "read_diff",
  "read_snapshot_file",
  "list_snapshot_directory",
  "search_snapshot",
  "list_project_rules",
  "read_ci_evidence",
] as const;

export type ReviewToolName = (typeof REVIEW_TOOL_NAMES)[number];

/** Same shape as the Board attempt ids the worker makes. */
const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * What a read covered, recorded in the tool's own output (which the model cannot forge): a diff by
 * character offsets, a file by line numbers at the head or base commit. Analysis derives the
 * report's inspection from these records in the session's tool results.
 */
export interface InspectionRecord {
  path: string;
  scope: "diff" | Side;
  from: number;
  to: number;
  total: number;
}

/** Snapshot bindings by attempt, written by trusted code before the attempt's session starts. */
export function snapshotStore(root: string) {
  const dir = join(root, "attempts");
  const file = (attemptId: string) => join(dir, `${attemptId}.json`);
  return {
    async save(snapshot: ReviewSnapshot): Promise<void> {
      if (!ATTEMPT_ID.test(snapshot.attemptId)) throw new Error("invalid attempt id");
      await mkdir(dir, { recursive: true });
      const temporary = `${file(snapshot.attemptId)}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(temporary, file(snapshot.attemptId));
    },
    async load(attemptId: string | null | undefined): Promise<ReviewSnapshot | null> {
      if (!attemptId || !ATTEMPT_ID.test(attemptId)) return null;
      try {
        return JSON.parse(await readText(file(attemptId), "utf8")) as ReviewSnapshot;
      } catch {
        return null;
      }
    },
  };
}

type Handler = (input: never, attemptId: string | null) => Promise<unknown>;

/**
 * The review tools' executors. The attempt comes from the session's authenticated initiator,
 * never from the model, and selects the snapshot; inputs only name paths and patterns inside it.
 * Nothing here writes to the repository, runs project code or touches the network.
 */
export function reviewTools(root: string): Record<ReviewToolName, Handler> {
  const store = snapshotStore(root);
  const bound = async (attemptId: string | null) => {
    const snapshot = await store.load(attemptId);
    if (!snapshot) {
      throw new Error(
        "No review snapshot is bound to this session: these tools serve review attempts only.",
      );
    }
    return snapshot;
  };
  return {
    async list_changed_files(_input: Record<string, never>, attemptId) {
      const snapshot = await bound(attemptId);
      return {
        repository: snapshot.repository.fullName,
        pullRequest: snapshot.pullRequest.number,
        base: { ref: snapshot.baseRef, sha: snapshot.baseSha },
        head: snapshot.headSha,
        mergeBase: snapshot.mergeBase,
        files: await changedFiles(snapshot),
      };
    },
    async read_diff(input: { path: string; offset?: number }, attemptId) {
      const read = await fileDiff(await bound(attemptId), input);
      const inspection: InspectionRecord = {
        path: read.path,
        scope: "diff",
        from: read.offset,
        to: read.offset + read.content.length,
        total: read.endsAt,
      };
      const { endsAt: _, ...rest } = read;
      return { ...rest, inspection };
    },
    async read_snapshot_file(
      input: { path: string; side?: Side; startLine?: number; endLine?: number },
      attemptId,
    ) {
      const read = await readFile(await bound(attemptId), input);
      const inspection: InspectionRecord = {
        path: read.path,
        scope: read.side,
        from: read.startLine,
        to: read.endLine,
        total: read.totalLines,
      };
      return { ...read, inspection };
    },
    async list_snapshot_directory(input: { path?: string; side?: Side }, attemptId) {
      return listDirectory(await bound(attemptId), input);
    },
    async search_snapshot(
      input: { pattern: string; side?: Side; path?: string; regex?: boolean },
      attemptId,
    ) {
      return search(await bound(attemptId), input);
    },
    async list_project_rules(_input: Record<string, never>, attemptId) {
      const snapshot = await bound(attemptId);
      return {
        baseline: `target branch ${snapshot.baseRef} at ${snapshot.baseSha}`,
        rules: await projectRules(snapshot, await changedFiles(snapshot)),
      };
    },
    async read_ci_evidence(_input: Record<string, never>, attemptId) {
      const snapshot = await bound(attemptId);
      const attribution =
        "External evidence: results the project's CI reported for the head commit, not run by the reviewer.";
      return snapshot.ci
        ? { attribution, ...snapshot.ci }
        : { attribution, unavailable: snapshot.ciUnavailable ?? "No CI results could be read." };
    },
  };
}

/** The authenticated session identity tools see (`ctx.session` in Eve). */
interface SessionIdentity {
  auth: { initiator: { attributes: Readonly<Record<string, string | readonly string[]>> } | null };
}

/**
 * The review attempt a session serves, from the identity that started it: the reviewer's channel
 * copies the operator-authenticated caller's attempt tag there. The model can neither see nor
 * change it, so it cannot point the tools at another attempt's snapshot.
 */
export function attemptOfSession(session: SessionIdentity): string | null {
  const attempt = session.auth.initiator?.attributes[REVIEW_ATTEMPT_ATTRIBUTE];
  return typeof attempt === "string" ? attempt : null;
}

/** Session identity attribute naming the review attempt. */
export const REVIEW_ATTEMPT_ATTRIBUTE = "reviewAttempt";

let shared: Record<ReviewToolName, Handler> | undefined;

/** One review tool's executor for Eve, over the workspace volume. */
export function reviewToolExecutor(name: ReviewToolName) {
  return (input: object, ctx: { session: SessionIdentity }) => {
    shared ??= reviewTools(process.env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR);
    return shared[name](input as never, attemptOfSession(ctx.session));
  };
}
