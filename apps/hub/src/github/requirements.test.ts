import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { specSection } from "./requirements.ts";

const TEMPLATE = new URL("../../../../.github/pull_request_template.md", import.meta.url);

describe("the spec section of a PR description", () => {
  it("is the text between the ## Spec heading and the next section", () => {
    const body = [
      "## Problem and change",
      "",
      "Retry failed payments.",
      "",
      "## Spec",
      "",
      "Retry a failed payment three times.",
      "Then mark it failed.",
      "",
      "## Validation",
      "",
      "pnpm validate",
    ].join("\n");

    expect(specSection(body)).toBe("Retry a failed payment three times.\nThen mark it failed.");
  });

  it("runs to the end of the description when it is the last section", () => {
    expect(specSection("## Problem\n\nA bug.\n\n## Spec\n\nFix the bug.\n")).toBe("Fix the bug.");
  });

  it("keeps ### headings inside the section", () => {
    const body = "## Spec\n\n### Goal\n\nFaster.\n\n### Non-goals\n\nNone.\n# Notes\n\nLater.";

    expect(specSection(body)).toBe("### Goal\n\nFaster.\n\n### Non-goals\n\nNone.");
  });

  it.each([
    ["backtick", "```"],
    ["tilde", "~~~"],
  ])("keeps heading-like lines inside a %s code fence", (_, fence) => {
    const block = `${fence}sh\n# install deps\npnpm install\n## not a section\n${fence}`;
    const body = `## Spec\n\nRun:\n\n${block}\n\nThen ship.\n\n## Validation\n\npnpm validate`;

    expect(specSection(body)).toBe(`Run:\n\n${block}\n\nThen ship.`);
  });

  it("ends at a heading after a fence that a shorter fence did not close", () => {
    const body = "## Spec\n\n````md\n```\n## Inner\n````\n\nDone.\n## Next\n\nLater.";

    expect(specSection(body)).toBe("````md\n```\n## Inner\n````\n\nDone.");
  });

  it("is absent when an unclosed HTML comment starts before the ## Spec heading", () => {
    expect(specSection("## Problem\n\n<!-- help\n\n## Spec\n\nFix the bug.")).toBeUndefined();
  });

  it("is absent when the PR template's placeholder is all the section holds", async () => {
    const template = await readFile(TEMPLATE, "utf8");

    expect(template).toMatch(/^## Spec\s*$/m);
    expect(specSection(template)).toBeUndefined();
  });

  it("is absent when the ## Spec heading is inside an HTML comment", () => {
    const body = "## Problem\n\nA bug.\n\n<!--\n## Spec\n\nFix the bug.\n-->\n";

    expect(specSection(body)).toBeUndefined();
  });

  it.each([
    ["no spec section", "## Problem\n\nA bug."],
    ["an empty spec section", "## Spec\n\n   \n\n## Validation\n\npnpm validate"],
    ["no description", null],
  ])("is absent for %s", (_, body) => {
    expect(specSection(body)).toBeUndefined();
  });

  it("matches the heading in any case and with trailing spaces", () => {
    expect(specSection("## SPEC   \r\nShip it.\r\n## Next")).toBe("Ship it.");
  });

  it("does not take a heading that only starts with Spec", () => {
    expect(specSection("## Specification\n\nShip it.")).toBeUndefined();
  });

  it("is the first section when the description has two", () => {
    expect(specSection("## Spec\n\nFirst.\n\n## Spec\n\nSecond.")).toBe("First.");
  });
});
