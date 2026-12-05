import { type ChangedFile, type RepositorySnapshot, readFile } from "../repository-snapshot.ts";
import { git } from "./git.ts";

export interface ProjectRule {
  path: string;
  kind: "agent-guide" | "standards" | "glossary" | "adr";
  at: "base" | "head" | "both";
  required: boolean;
  changedByPr: ChangedFile["status"] | null;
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
