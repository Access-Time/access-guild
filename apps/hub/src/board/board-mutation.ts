import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";

export type BoardMutation = {
  db: DatabaseWriter;
  now: number;
  scheduleLeaseExpiry: (task: Id<"tasks">, epoch: number, until: number) => Promise<void>;
};
