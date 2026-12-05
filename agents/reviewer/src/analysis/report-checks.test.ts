import type {
  ChangedFile,
  ProjectRule,
  RepositorySnapshot,
} from "@access-guild/repository-snapshot";
import { describe, expect, it } from "vitest";
import { quotedIn, type ReviewFacts, trivialAllowed } from "./report-checks.ts";

const file = (path: string, lines: number, more: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: "modified",
  additions: lines,
  deletions: 0,
  binary: false,
  readability: "material",
  ...more,
});

const facts = (changed: ChangedFile[], more: Partial<ReviewFacts> = {}): ReviewFacts => ({
  snapshot: {} as RepositorySnapshot,
  changed,
  rules: [],
  requirements: { sources: [] },
  ...more,
});

describe("trivial depth", () => {
  it("allows a small documentation-only change", () => {
    expect(
      trivialAllowed(
        facts([
          file("docs/notes.md", 3),
          file("pnpm-lock.yaml", 400, { readability: "not-material" }),
        ]),
      ),
    ).toBe(true);
  });

  it("refuses code, a large change, a changed rule or a retrieved source", () => {
    expect(trivialAllowed(facts([file("src/payments.ts", 1)]))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 21)]))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 1, { additions: null })]))).toBe(false);
    const rule: ProjectRule = {
      path: "AGENTS.md",
      kind: "agent-guide",
      at: "both",
      required: true,
      changedByPr: "modified",
    };
    expect(trivialAllowed(facts([file("AGENTS.md", 1)], { rules: [rule] }))).toBe(false);
    expect(
      trivialAllowed(
        facts([file("docs/notes.md", 1)], {
          requirements: {
            sources: [{ id: "R1", kind: "link", url: "https://example.org", status: "retrieved" }],
          },
        }),
      ),
    ).toBe(false);
  });
});

describe("requirement quotes", () => {
  const source = "## Requirements\n\n1. Refunds are refused more than **30 days** after capture.";

  it("finds a quote across markdown emphasis and in parts joined by an ellipsis", () => {
    expect(quotedIn("Refunds are refused more than 30 days after capture.", source)).toBe(true);
    expect(quotedIn("Refunds are refused ... 30 days after capture", source)).toBe(true);
  });

  it("refuses invented words and parts too short to be a requirement", () => {
    expect(quotedIn("Refunds are refused after 14 days.", source)).toBe(false);
    expect(quotedIn("Refunds ... 30 days", source)).toBe(false);
  });
});
