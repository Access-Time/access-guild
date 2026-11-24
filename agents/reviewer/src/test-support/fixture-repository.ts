import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A synthetic project with known rules and a flawed PR, built with real git. */
export interface FixtureRepository {
  /** Working repository; its `.git` serves as a repository cache or a remote. */
  dir: string;
  gitDir: string;
  baseSha: string;
  headSha: string;
  /** Branch names of the target branch and the PR head. */
  baseRef: string;
  headRef: string;
}

const run = (dir: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
      GIT_AUTHOR_DATE: "2026-11-01T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-01T10:00:00Z",
    },
  })
    .toString()
    .trim();

function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

export const BASE_FILES: Record<string, string> = {
  "AGENTS.md": "# Agent guide\n\nFollow CODING_STANDARDS.md. Use GLOSSARY.md terms.\n",
  "CODING_STANDARDS.md":
    "# Coding standards\n\n- Money is integer cents. Never use floating point for amounts.\n- Refunds must reject zero or negative amounts.\n",
  "GLOSSARY.md": "# Glossary\n\n**Refund**: money returned to a customer for a captured charge.\n",
  "docs/adr/0001-integer-cents.md":
    "# 1. Integer cents\n\nStatus: Accepted\n\nAll amounts are integer cents.\n",
  "docs/adr/0002-event-sourcing.md": "# 2. Event sourcing\n\nStatus: Proposed\n\nMaybe later.\n",
  "src/payments.ts":
    'export function refund(amountCents: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  return amountCents;\n}\n',
  "src/api/AGENTS.md": "# API rules\n\nEvery handler validates its input.\n",
  "src/api/handler.ts": "export const handler = () => 'ok';\n",
  "docs/notes.md": "# Notes\n",
};

/**
 * Base commit: rules, glossary, ADRs and code. Head commit (the PR): makes refunds take float
 * dollars and accept zero, weakens the money rule in CODING_STANDARDS.md, adds code git reads as
 * binary, a lockfile and a symlink pointing outside the repository.
 */
export function createFixtureRepository(
  headFiles: Record<string, string | Buffer> = {
    "src/payments.ts":
      'export function refund(amount: number): number {\n  // amounts in dollars\n  if (amount < 0) throw new Error("invalid amount");\n  return amount * 100;\n}\n',
    "CODING_STANDARDS.md":
      "# Coding standards\n\n- Money may be floating point dollars where convenient.\n- Refunds must reject zero or negative amounts.\n",
    "src/generated.ts": Buffer.from([0x65, 0x78, 0x00, 0x01, 0x02, 0x0a]),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  },
): FixtureRepository {
  const dir = mkdtempSync(join(tmpdir(), "review-fixture-"));
  run(dir, "init", "-q", "-b", "main");
  write(dir, BASE_FILES);
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "base");
  const baseSha = run(dir, "rev-parse", "HEAD");
  run(dir, "checkout", "-q", "-b", "feature");
  write(dir, headFiles);
  symlinkSync("/run/secrets/reviewer_proxy_key", join(dir, "secret-link"));
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "pr");
  const headSha = run(dir, "rev-parse", "HEAD");
  run(dir, "checkout", "-q", "main");
  return { dir, gitDir: join(dir, ".git"), baseSha, headSha, baseRef: "main", headRef: "feature" };
}

/** Runs git in a fixture repository, for tests that move it on. */
export function fixtureGit(dir: string, ...args: string[]): string {
  return run(dir, ...args);
}
