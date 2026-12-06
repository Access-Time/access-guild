import { v } from "convex/values";
import { internalAction } from "./_generated/server.js";

export const deliver = internalAction({
  args: { taskId: v.id("tasks"), deliveryAttempt: v.number() },
  returns: v.null(),
  handler: async () => null,
});
