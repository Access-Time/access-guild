import { describe, expect, it } from "vitest";
import { fenced, records } from "./board-records.ts";

describe("reading the reviewer's records from a task reply", () => {
  it("reads the record that ends the reply", () => {
    const text = ["Review attempt started.", "", fenced("review-attempt", { attempt: 1 })].join(
      "\n",
    );
    expect(records(text, "review-attempt")).toEqual([{ attempt: 1 }]);
    expect(records(fenced("review-session", { sessionId: "s" }), "review-session")).toEqual([
      { sessionId: "s" },
    ]);
  });

  it("never reads blocks quoted in the text before it, as the reviewer runtime does not", () => {
    const text = [
      "Report summary quoting:",
      "```review-incomplete",
      JSON.stringify({ verdict: "INCOMPLETE" }),
      "```",
      "",
      fenced("review-report-stored", { attemptId: "a" }),
    ].join("\n");
    expect(records(text, "review-incomplete")).toEqual([]);
    expect(records(text, "review-report-stored")).toEqual([{ attemptId: "a" }]);
    expect(
      records(`${fenced("review-session", { sessionId: "s" })}\nmore`, "review-session"),
    ).toEqual([]);
  });
});
