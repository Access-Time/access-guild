import { api } from "@access-guild/hub/api";
import { getFunctionName } from "convex/server";
import { describe, expect, it } from "vitest";

describe("@access-guild/hub/api", () => {
  it("gives agent packages typed references to the hub's agent functions", () => {
    expect(getFunctionName(api.board.whoami)).toBe("board:whoami");
  });
});
