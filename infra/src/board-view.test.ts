import { describe, expect, it } from "vitest";
import {
  boardViewCommand,
  canReadChannel,
  openTasks,
  selectTasks,
  TASK_PAGE_MAX,
  TASK_PAGE_SIZE,
  type TaskSummary,
} from "./board-view.ts";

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
  const listed: TaskSummary[] = [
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
  ];
  const open = { tasks: listed, complete: true };

  it("prints one line per task of the channel, without Board's own labels", () => {
    expect(selectTasks(open, "review")).toBe(
      "#msg_1  claimed    until 2026-12-02T08:14:05.153Z  Review access-time/app#7 at abc123  kind=review pr=7",
    );
  });

  it("keeps the JSON shape, narrowed to the channel, with --json", () => {
    const json = JSON.parse(selectTasks(open, "review", true));
    expect(json.tasks).toHaveLength(1);
    expect(json.complete).toBe(true);
  });

  it("says when the channel has no open task", () => {
    expect(selectTasks(open, "general")).toBe("no open tasks in general");
  });

  it("never says a channel has no open task when the list was cut short", () => {
    const cut = { tasks: listed, complete: false };
    expect(selectTasks(cut, "general")).toBe(
      "no open tasks in general among the first 2 on the board; more may exist",
    );
    expect(selectTasks(cut, "review").split("\n")).toEqual([
      expect.stringMatching(/^#msg_1 /),
      "(cut short: read the first 2 open tasks on the board; more may exist)",
    ]);
    expect(JSON.parse(selectTasks(cut, "review", true)).complete).toBe(false);
  });
});

describe("openTasks", () => {
  /** A page of `count` open tasks numbered from `from`, in `channel`, with Board's cursor. */
  const page = (from: number, count: number, channel = "general") => {
    const tasks = Array.from({ length: count }, (_, index) => ({
      message: { id: `msg_${from + index}`, channel, text: "task" },
    }));
    return JSON.stringify({ tasks, cursor: tasks.at(-1)?.message.id ?? "0" });
  };

  it("reads one page when it is not full", () => {
    const asked: (string | undefined)[] = [];
    const open = openTasks((after) => {
      asked.push(after);
      return page(0, 3);
    });
    expect(asked).toEqual([undefined]);
    expect(open).toMatchObject({ complete: true });
    expect(open.tasks).toHaveLength(3);
  });

  it("follows Board's cursor past full pages, so a channel's tasks after the first page are found", () => {
    const asked: (string | undefined)[] = [];
    const open = openTasks((after) => {
      asked.push(after);
      if (after === undefined) return page(0, TASK_PAGE_SIZE);
      return page(TASK_PAGE_SIZE, 1, "review");
    });
    expect(asked).toEqual([undefined, `msg_${TASK_PAGE_SIZE - 1}`]);
    expect(open.complete).toBe(true);
    expect(selectTasks(open, "review")).toMatch(new RegExp(`^#msg_${TASK_PAGE_SIZE} `));
  });

  it("stops after its page limit and marks the list as cut short", () => {
    let pages = 0;
    const open = openTasks(() => page(pages++ * TASK_PAGE_SIZE, TASK_PAGE_SIZE));
    expect(pages).toBe(TASK_PAGE_MAX);
    expect(open.complete).toBe(false);
    expect(open.tasks).toHaveLength(TASK_PAGE_MAX * TASK_PAGE_SIZE);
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
