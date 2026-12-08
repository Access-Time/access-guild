import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { Refusal } from "@access-guild/contracts/refusal";
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api.js";
import schema from "../convex/schema.ts";

export const hubModules = import.meta.glob([
  "../convex/**/*.ts",
  "../convex/**/*.js",
  "!**/*.d.ts",
]);

export function hubTest() {
  return convexTest(schema, hubModules);
}

export type HubTest = ReturnType<typeof hubTest>;

export function machineKeyFor(t: HubTest, machine: string, role: AgentRole) {
  return t.action(internal.agents.makeMachineKey, { machine, role });
}

export async function refusalOf(call: Promise<unknown>): Promise<Refusal> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error instanceof ConvexError && isRefusal(error.data)) return error.data;
  throw new Error(`expected a refusal, got ${String(error)}`);
}

function isRefusal(data: unknown): data is Refusal {
  return (
    typeof data === "object" &&
    data !== null &&
    "code" in data &&
    typeof data.code === "string" &&
    "reason" in data &&
    typeof data.reason === "string"
  );
}
