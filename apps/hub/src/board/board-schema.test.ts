import type { ReviewRequest } from "@access-guild/contracts";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { PULL_REQUEST_TASK_KINDS } from "@access-guild/contracts/pull-request-task";
import type { Infer } from "convex/values";
import { describe, expectTypeOf, it } from "vitest";
import type { agentRole, reviewRequest, taskKind } from "../../convex/schema.ts";

describe("Board schema", () => {
  it("stores the review request contract as a typed object", () => {
    expectTypeOf<Infer<typeof reviewRequest>>().toEqualTypeOf<ReviewRequest>();
  });

  it("keeps the agent roles and task kinds of the contracts", () => {
    expectTypeOf<Infer<typeof agentRole>>().toEqualTypeOf<AgentRole>();
    expectTypeOf<Infer<typeof taskKind>>().toEqualTypeOf<
      (typeof PULL_REQUEST_TASK_KINDS)[number]
    >();
  });
});
