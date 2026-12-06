import { v } from "convex/values";
import { checkAgentAccess } from "../src/agents/agent-access.ts";
import { query } from "./_generated/server.js";
import { agentRole } from "./schema.ts";

export const whoami = query({
  args: { machineKey: v.string() },
  returns: v.object({ machine: v.string(), role: agentRole }),
  handler: async (ctx, { machineKey }) => {
    const agent = await checkAgentAccess(ctx.db, machineKey);
    return { machine: agent.machine, role: agent.role };
  },
});
