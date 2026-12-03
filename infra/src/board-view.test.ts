import { describe, expect, it } from "vitest";
import { boardViewCommand, canReadChannel, selectTasks } from "./board-view.ts";

describe("boardViewCommand", () => {
  it("lists every open task as JSON by default, for the channel to be selected here", () => {
    expect(boardViewCommand({ channel: "review" })).toEqual({
      view: "tasks",
      args: ["tasks", "--json", "--limit", "500"],
      selectsTasks: true,
    });
  });

  it.each([
    ["read", ["read", "review"]],
    ["tail", ["tail", "review"]],
    ["whoami", ["whoami"]],
  ])("maps %s to the Board CLI", (view, args) => {
    expect(boardViewCommand({ view, channel: "review" })).toEqual({
      view,
      args,
      selectsTasks: false,
    });
  });

  it("uses the configured channel, the team and JSON output when given", () => {
    expect(
      boardViewCommand({ view: "read", channel: "review-staging", team: "access-time", json: true })
        .args,
    ).toEqual(["read", "review-staging", "--scope", "access-time", "--json"]);
  });

  it("refuses a view that could write to Board", () => {
    expect(() => boardViewCommand({ view: "post", channel: "review" })).toThrow(
      /tasks, read, tail or whoami/,
    );
  });
});

describe("selectTasks", () => {
  const output = JSON.stringify({
    tasks: [
      {
        message: {
          id: "msg_1",
          channel: "review",
          text: "Review access-time/app#7 at abc123\n\nbody",
          labels: { kind: "review", pr: "7", "board.task": "claimed" },
          task: { state: "claimed", claim: { until: "2026-12-02T08:14:05.153Z" } },
        },
      },
      {
        message: {
          id: "msg_2",
          channel: "review-acceptance",
          text: "Review fixture",
          labels: {},
          task: { state: "ready", claim: null },
        },
      },
    ],
    cursor: null,
  });

  it("prints one line per task of the channel, without Board's own labels", () => {
    expect(selectTasks(output, "review")).toBe(
      "#msg_1  claimed    until 2026-12-02T08:14:05.153Z  Review access-time/app#7 at abc123  kind=review pr=7",
    );
  });

  it("keeps the JSON shape, narrowed to the channel, with --json", () => {
    expect(JSON.parse(selectTasks(output, "review", true)).tasks).toHaveLength(1);
  });

  it("says when the channel has no open task", () => {
    expect(selectTasks(output, "general")).toBe("no open tasks in general");
  });
});

describe("canReadChannel", () => {
  const whoami = (can: Record<string, string[] | string>) => JSON.stringify({ can });

  it("lets the channel's own pattern win over *", () => {
    expect(canReadChannel(whoami({ "*": ["read", "post"], review: [] }), "review")).toBe(false);
    expect(canReadChannel(whoami({ "*": [], review: ["read"] }), "review")).toBe(true);
  });

  it("uses the longest matching prefix, then *", () => {
    const can = whoami({ "*": ["read"], "work/": [], "work/review/": ["read"] });
    expect(canReadChannel(can, "work/review/one")).toBe(true);
    expect(canReadChannel(can, "work/other")).toBe(false);
    expect(canReadChannel(can, "general")).toBe(true);
  });

  it("refuses a channel nothing grants", () => {
    expect(canReadChannel(whoami({}), "review")).toBe(false);
  });
});
