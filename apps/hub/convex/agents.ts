import { v } from "convex/values";
import { machineKeyHash, newMachineKey } from "../src/agents/machine-key.ts";
import {
  listMachineKeys as list,
  registerMachineKey as register,
  revokeMachineKey as revoke,
} from "../src/agents/machine-keys.ts";
import { agentRole, agentStatus } from "../src/schema/board.ts";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { internalAction, internalMutation, internalQuery } from "./_generated/server.js";

const madeMachineKey = v.object({
  agent: v.id("agents"),
  machine: v.string(),
  role: agentRole,
  key: v.string(),
});

export const makeMachineKey = internalAction({
  args: { machine: v.string(), role: agentRole },
  returns: madeMachineKey,
  handler: async (ctx, { machine, role }) => {
    const key = newMachineKey();
    const agent: Id<"agents"> = await ctx.runMutation(internal.agents.registerMachineKey, {
      machine,
      role,
      keyHash: await machineKeyHash(key),
    });
    return { agent, machine, role, key };
  },
});

export const registerMachineKey = internalMutation({
  args: { machine: v.string(), role: agentRole, keyHash: v.string() },
  returns: v.id("agents"),
  handler: (ctx, args) => register(ctx.db, { ...args, now: Date.now() }),
});

export const listMachineKeys = internalQuery({
  args: {},
  returns: v.array(
    v.object({
      agent: v.id("agents"),
      machine: v.string(),
      role: agentRole,
      status: agentStatus,
      createdAt: v.number(),
      seenAt: v.optional(v.number()),
    }),
  ),
  handler: (ctx) => list(ctx.db),
});

export const revokeMachineKey = internalMutation({
  args: { agent: v.id("agents") },
  returns: v.null(),
  handler: async (ctx, { agent }) => {
    await revoke(ctx.db, agent, Date.now());
    return null;
  },
});
