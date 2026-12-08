import type { Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";

export type BoardRead = { db: DatabaseReader; now: number };

export type BoardMutation = {
  db: DatabaseWriter;
  now: number;
  scheduleLeaseExpiry: (task: Id<"tasks">, epoch: number, until: number) => Promise<void>;
  schedulePublication: (task: Id<"tasks">) => Promise<void>;
  scheduleReviewReaction: (task: Id<"tasks">, trigger: "claimed" | "failed") => Promise<void>;
};
