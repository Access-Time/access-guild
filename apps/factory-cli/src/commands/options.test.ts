import { describe, expect, it } from "vitest";
import { agentRole, perAgentValue } from "./options.ts";

describe("perAgentValue", () => {
  it("gathers one value per agent from repeated flags, the last one winning", () => {
    const first = perAgentValue("reviewer=gpt-6.2-sol");

    expect(perAgentValue("reviewer=claude-opus-5-5", first)).toEqual({
      reviewer: "claude-opus-5-5",
    });
  });

  it("refuses an unknown role and a value without a role", () => {
    expect(() => perAgentValue("writer=gpt-6.2-sol")).toThrow(/Unknown agent role "writer"/);
    expect(() => perAgentValue("gpt-6.2-sol")).toThrow(/<role>=<value>/);
  });
});

describe("agentRole", () => {
  it("accepts exactly one known role", () => {
    expect(agentRole("reviewer")).toBe("reviewer");
    expect(() => agentRole("reviewer,reviewer")).toThrow(/Name one agent role/);
  });
});
