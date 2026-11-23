import { describe, expect, it } from "vitest";
import { fenced, recordsIn, trailingRecord } from "./board-records.ts";

const reply = (text: string) => ({ text }) as Parameters<typeof recordsIn>[0][number];

describe("reading the reviewer's records from a task reply", () => {
  it("reads the record that ends the reply", () => {
    const text = ["Review attempt started.", "", fenced("review-attempt", { attempt: 1 })].join(
      "\n",
    );
    expect(trailingRecord(text, "review-attempt")).toEqual({ attempt: 1 });
    expect(trailingRecord(fenced("review-session", { sessionId: "s" }), "review-session")).toEqual({
      sessionId: "s",
    });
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
    expect(trailingRecord(text, "review-incomplete")).toBeUndefined();
    expect(trailingRecord(text, "review-report-stored")).toEqual({ attemptId: "a" });
    expect(
      trailingRecord(`${fenced("review-session", { sessionId: "s" })}\nmore`, "review-session"),
    ).toBeUndefined();
  });

  it("collects each reply's record of a kind, in thread order", () => {
    const replies = [
      reply(fenced("review-session", { sessionId: "a" })),
      reply("no record"),
      reply(`Started.\n\n${fenced("review-session", { sessionId: "b" })}`),
    ];
    expect(recordsIn(replies, "review-session")).toEqual([{ sessionId: "a" }, { sessionId: "b" }]);
  });
});
