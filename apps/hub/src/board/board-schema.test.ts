import type { AgentRole, TaskKind } from "@access-guild/contracts/agent-roles";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import type { Infer } from "convex/values";
import { describe, expectTypeOf, it } from "vitest";
import type { agentRole, taskKind, taskRequest } from "../schema/board.ts";

describe("Board schema", () => {
  it("stores the task request contract as a typed object", () => {
    expectTypeOf<Infer<typeof taskRequest>>().toEqualTypeOf<TaskRequest>();
  });

  it("keeps the agent roles and task kinds of the contracts", () => {
    expectTypeOf<Infer<typeof agentRole>>().toEqualTypeOf<AgentRole>();
    expectTypeOf<Infer<typeof taskKind>>().toEqualTypeOf<TaskKind>();
  });
});
