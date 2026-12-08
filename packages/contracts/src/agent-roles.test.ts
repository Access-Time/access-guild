import { describe, expect, it } from "vitest";
import { AGENT_ROLES, agentRoleOf, TASK_KINDS, taskKindOf } from "./agent-roles.ts";

describe("agent roles", () => {
  it("gives each role its own task kind, so a machine key works one kind only", () => {
    expect(new Set(TASK_KINDS).size).toBe(AGENT_ROLES.length);
  });

  it("finds the role of each task kind", () => {
    for (const role of AGENT_ROLES) expect(agentRoleOf(taskKindOf(role))).toBe(role);
  });
});
