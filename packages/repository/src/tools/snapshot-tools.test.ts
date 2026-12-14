import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "../../testing/fixture-repository.ts";
import { MAX_CHUNK, type RepositorySnapshot } from "../repository-snapshot.ts";
import { requirementStore, snapshotStore } from "../snapshot/attempt-workspace.ts";
import { SNAPSHOT_TOOL_NAMES, snapshotTools } from "./snapshot-tools.ts";

const ATTEMPT = "review-812-e1-a1";
const NO_SPEC_ATTEMPT = "review-814-e1-a1";
const READER = { agent: "reviewer", sessionId: null };
let repo: FixtureRepository;
let root: string;
let tools: ReturnType<typeof snapshotTools>;

beforeAll(async () => {
  repo = createFixtureRepository();
  root = mkdtempSync(join(tmpdir(), "review-workspace-"));
  const snapshot: RepositorySnapshot = {
    attemptId: ATTEMPT,
    repository: { id: 1001, fullName: "acme/web" },
    pullRequest: { number: 12 },
    gitDir: repo.gitDir,
    baseRef: "main",
    baseSha: repo.baseSha,
    headSha: repo.headSha,
    mergeBase: repo.baseSha,
    ci: {
      source: "GitHub check runs and commit statuses for the head commit",
      summary: "1 check run: build success",
      checks: [{ name: "build", status: "completed", conclusion: "success" }],
    },
  };
  await snapshotStore(root).save(snapshot);
  await requirementStore(root).save(ATTEMPT, {
    description: { title: "Refuse late refunds", body: "Closes the refund gap." },
    spec: `# Refunds\n\n${"Refunds are refused after 30 days. ".repeat(2000)}`,
  });
  await snapshotStore(root).save({ ...snapshot, attemptId: NO_SPEC_ATTEMPT });
  await requirementStore(root).save(NO_SPEC_ATTEMPT, {
    description: { title: "Fix a typo", body: "" },
  });
  tools = snapshotTools(root);
});

const call = (
  name: (typeof SNAPSHOT_TOOL_NAMES)[number],
  input: object,
  attempt: string | null = ATTEMPT,
) => tools[name](input, attempt, READER);

describe("snapshot tools over a pinned snapshot", () => {
  it("offers only narrow read tools: no shell, edit, write, fetch or execution", () => {
    expect([...SNAPSHOT_TOOL_NAMES].sort()).toEqual([
      "list_changed_files",
      "list_project_rules",
      "list_snapshot_directory",
      "read_ci_evidence",
      "read_diff",
      "read_requirement_source",
      "read_snapshot_file",
      "search_snapshot",
    ]);
    expect(Object.keys(tools).sort()).toEqual([...SNAPSHOT_TOOL_NAMES].sort());
  });

  it("lists the PR's changed files and says which ones are material, unreadable or generated", async () => {
    const { files } = (await call("list_changed_files", {})) as {
      files: { path: string; status: string; readability: string }[];
    };
    const byPath = Object.fromEntries(files.map((file) => [file.path, file]));
    expect(byPath["src/payments.ts"]).toMatchObject({
      status: "modified",
      readability: "material",
    });
    expect(byPath["CODING_STANDARDS.md"]).toMatchObject({ readability: "material" });
    expect(byPath["src/generated.ts"]).toMatchObject({
      status: "added",
      bytes: null,
      readability: "unreadable",
    });
    expect(byPath["pnpm-lock.yaml"]).toMatchObject({ readability: "not-material", bytes: 23 });
    expect(byPath["secret-link"]).toMatchObject({ status: "added" });
  });

  it("reads a changed file's diff and records exactly what was read", async () => {
    const read = (await call("read_diff", { path: "src/payments.ts" })) as {
      content: string;
      nextOffset: number | null;
      inspection: { path: string; scope: string; from: number; to: number; total: number };
    };
    expect(read.content).toContain("+  return amount * 100;");
    expect(read.nextOffset).toBeNull();
    expect(read.inspection).toEqual({
      path: "src/payments.ts",
      scope: "diff",
      from: 0,
      to: read.content.length,
      total: read.content.length,
    });
  });

  it("reads surrounding code at the head and the target branch's rules at the base", async () => {
    const head = (await call("read_snapshot_file", {
      path: "src/payments.ts",
      startLine: 2,
      endLine: 3,
    })) as {
      content: string;
      complete: boolean;
      inspection: { scope: string; from: number; to: number; total: number };
    };
    expect(head.content).toBe(
      '  // amounts in dollars\n  if (amount < 0) throw new Error("invalid amount");',
    );
    expect(head.complete).toBe(false);
    expect(head.inspection).toMatchObject({ scope: "head", from: 2, to: 3, total: 5 });

    const rules = (await call("read_snapshot_file", {
      path: "CODING_STANDARDS.md",
      side: "base",
    })) as {
      content: string;
      complete: boolean;
    };
    expect(rules.content).toContain("Never use floating point");
    expect(rules.complete).toBe(true);
  });

  it("finds the governing rules on the target branch, which ones the PR edits and accepted ADRs", async () => {
    const { rules } = (await call("list_project_rules", {})) as {
      rules: {
        path: string;
        kind: string;
        required: boolean;
        changedByPr: string | null;
        status?: string;
      }[];
    };
    const byPath = Object.fromEntries(rules.map((rule) => [rule.path, rule]));
    expect(byPath["AGENTS.md"]).toMatchObject({
      kind: "agent-guide",
      required: true,
      changedByPr: null,
    });
    expect(byPath["CODING_STANDARDS.md"]).toMatchObject({
      kind: "standards",
      required: true,
      changedByPr: "modified",
    });
    expect(byPath["GLOSSARY.md"]).toMatchObject({ kind: "glossary", required: true });
    expect(byPath["docs/adr/0001-integer-cents.md"]).toMatchObject({
      kind: "adr",
      required: false,
      status: "accepted",
    });
    expect(byPath["docs/adr/0002-event-sourcing.md"]).toMatchObject({ status: "proposed" });
    expect(byPath["src/api/AGENTS.md"]).toMatchObject({ required: false });
  });

  it("searches for text literally: shell syntax in a pattern is never executed", async () => {
    const marker = join(root, "pwned");
    const found = (await call("search_snapshot", { pattern: `$(touch ${marker})` })) as {
      matches: unknown[];
    };
    expect(found.matches).toEqual([]);
    expect(existsSync(marker)).toBe(false);

    const refund = (await call("search_snapshot", { pattern: "refund(", side: "base" })) as {
      matches: { path: string; line: number }[];
    };
    expect(refund.matches).toEqual([
      {
        path: "src/payments.ts",
        line: 1,
        text: "export function refund(amountCents: number): number {",
      },
    ]);
  });

  it("refuses paths outside the snapshot, repository metadata and secrets, and never follows symlinks", async () => {
    for (const path of [
      "../../../run/secrets/reviewer_model_key",
      "/run/secrets/reviewer_model_key",
      "/etc/passwd",
      ".git/config",
      "src/../../outside",
      "src\u0000/payments.ts",
    ]) {
      await expect(call("read_snapshot_file", { path })).rejects.toThrow(/path|metadata|snapshot/);
    }
    const link = (await call("read_snapshot_file", { path: "secret-link" })) as {
      content: string;
      kind: string;
    };
    expect(link.kind).toBe("symlink");
    expect(link.content).toBe("(symlink to /run/secrets/reviewer_model_key; not followed)");
    await expect(call("read_snapshot_file", { path: "src/generated.ts" })).rejects.toThrow(
      /binary/,
    );
  });

  it("answers nothing to a session no attempt bound a snapshot to", async () => {
    await expect(call("list_changed_files", {}, null)).rejects.toThrow(/no PR snapshot/i);
    await expect(call("list_changed_files", {}, "review-999-e1-a1")).rejects.toThrow(
      /no PR snapshot/i,
    );
    await expect(call("list_changed_files", {}, "../../etc/passwd")).rejects.toThrow(
      /no PR snapshot/i,
    );
  });

  it("answers nothing to an attempt whose stored snapshot record is not a snapshot", async () => {
    const attemptId = "review-813-e1-a1";
    writeFileSync(join(root, "attempts", `${attemptId}.json`), JSON.stringify({ attemptId }));

    await expect(call("list_changed_files", {}, attemptId)).rejects.toThrow(/no PR snapshot/i);
  });

  it("refuses a tool input its schema does not allow, reading nothing", async () => {
    await expect(call("read_diff", { path: "src/payments.ts", offset: -1 })).rejects.toThrow(
      /offset/,
    );
    await expect(call("read_requirement_source", {})).rejects.toThrow(/id/);
  });

  it("returns existing CI results as external evidence the agent did not produce", async () => {
    const ci = (await call("read_ci_evidence", {})) as { attribution: string; checks: unknown[] };
    expect(ci.attribution).toMatch(/not run by this agent/i);
    expect(ci.checks).toEqual([{ name: "build", status: "completed", conclusion: "success" }]);
  });

  it("leaves the repository exactly as it was after every tool ran", async () => {
    const refsBefore = fixtureGit(repo.dir, "for-each-ref");
    const filesBefore = readdirSync(repo.dir).sort();
    for (const name of SNAPSHOT_TOOL_NAMES)
      await call(
        name,
        name === "read_diff"
          ? { path: "src/payments.ts" }
          : name === "read_snapshot_file"
            ? { path: "AGENTS.md" }
            : name === "search_snapshot"
              ? { pattern: "x" }
              : name === "read_requirement_source"
                ? { id: "SPEC" }
                : {},
      );
    expect(fixtureGit(repo.dir, "for-each-ref")).toBe(refsBefore);
    expect(fixtureGit(repo.dir, "status", "--porcelain")).toBe("");
    expect(readdirSync(repo.dir).sort()).toEqual(filesBefore);
  });

  it("reads the spec in pages and records what was read", async () => {
    const first = (await call("read_requirement_source", { id: "SPEC" })) as {
      content: string;
      nextOffset: number | null;
      inspection: { path: string; scope: string; from: number; to: number; total: number };
    };
    expect(first.content.startsWith("# Refunds")).toBe(true);
    expect(first.inspection).toEqual({
      path: "SPEC",
      scope: "requirement",
      from: 0,
      to: 40_000,
      total: 70_011,
    });
    const second = (await call("read_requirement_source", {
      id: "SPEC",
      offset: first.nextOffset,
    })) as { nextOffset: number | null; inspection: { to: number } };
    expect(second.nextOffset).toBeNull();
    expect(second.inspection.to).toBe(70_011);
  });

  it("reads the PR title and description as PR", async () => {
    const description = await call("read_requirement_source", { id: "PR" });
    expect(description).toMatchObject({
      id: "PR",
      kind: "pull-request-description",
      content: "# Refuse late refunds\n\nCloses the refund gap.",
      nextOffset: null,
    });
  });

  it("says a PR without a spec has none, and reads nothing but SPEC and PR", async () => {
    await expect(call("read_requirement_source", { id: "SPEC" }, NO_SPEC_ATTEMPT)).rejects.toThrow(
      /no spec.*## Spec.*Do not assume/,
    );
    await expect(
      call("read_requirement_source", { id: "PR" }, NO_SPEC_ATTEMPT),
    ).resolves.toMatchObject({ content: "# Fix a typo\n\n" });
    await expect(call("read_requirement_source", { id: "ISSUE-7" })).rejects.toThrow();
    await expect(
      call("read_requirement_source", { id: "SPEC" }, "review-999-e1-a1"),
    ).rejects.toThrow(/No PR snapshot/);
  });
});

describe("snapshot read limits", () => {
  let limitedTools: ReturnType<typeof snapshotTools>;
  beforeAll(async () => {
    const fixture = createFixtureRepository({
      "src/huge.ts": "x\n".repeat(6 * 1024 * 1024),
      "src/long.ts": "x".repeat(MAX_CHUNK + 1),
      "src/pages.ts": `${"a".repeat(MAX_CHUNK)}\nb\n`,
      "src/later.ts": `first\n${"x".repeat(MAX_CHUNK + 1)}\nlast\n`,
    });
    const workspace = mkdtempSync(join(tmpdir(), "review-limits-"));
    await snapshotStore(workspace).save({
      attemptId: ATTEMPT,
      repository: { id: 1001, fullName: "acme/web" },
      pullRequest: { number: 12 },
      gitDir: fixture.gitDir,
      baseRef: "main",
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      mergeBase: fixture.baseSha,
      ci: null,
    });
    limitedTools = snapshotTools(workspace);
  });

  it("refuses a truncated Git diff even when asked for its apparent last page", async () => {
    for (const offset of [0, 16 * 1024 * 1024]) {
      await expect(
        limitedTools.read_diff({ path: "src/huge.ts", offset }, ATTEMPT, READER),
      ).rejects.toThrow(/diff exceeds the read limit/);
    }
  });

  it("refuses an oversized line instead of issuing full line coverage", async () => {
    await expect(
      limitedTools.read_snapshot_file({ path: "src/long.ts" }, ATTEMPT, READER),
    ).rejects.toThrow(/line 1 exceeds the read limit/);
  });

  it("pages whole lines including a line exactly at the character limit", async () => {
    const first = await limitedTools.read_snapshot_file({ path: "src/pages.ts" }, ATTEMPT, READER);
    expect(first).toMatchObject({
      content: "a".repeat(MAX_CHUNK),
      complete: false,
      inspection: { from: 1, to: 1, total: 2 },
    });
    const last = await limitedTools.read_snapshot_file(
      { path: "src/pages.ts", startLine: 2 },
      ATTEMPT,
      READER,
    );
    expect(last).toMatchObject({ content: "b", inspection: { from: 2, to: 2, total: 2 } });
  });

  it("never credits a later oversized line, including when the caller skips past it", async () => {
    const first = await limitedTools.read_snapshot_file({ path: "src/later.ts" }, ATTEMPT, READER);
    expect(first).toMatchObject({
      content: "first",
      complete: false,
      inspection: { from: 1, to: 1, total: 3 },
    });
    await expect(
      limitedTools.read_snapshot_file({ path: "src/later.ts", startLine: 2 }, ATTEMPT, READER),
    ).rejects.toThrow(/line 2 exceeds the read limit/);
    const last = await limitedTools.read_snapshot_file(
      { path: "src/later.ts", startLine: 3 },
      ATTEMPT,
      READER,
    );
    expect(last).toMatchObject({
      content: "last",
      complete: false,
      inspection: { from: 3, to: 3, total: 3 },
    });
  });
});
