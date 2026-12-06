import { cronJobs } from "convex/server";
import { internal } from "./_generated/api.js";

const crons = cronJobs();

crons.daily(
  "delete unused report files",
  { hourUTC: 3, minuteUTC: 0 },
  internal.board.deleteUnusedReports,
  {},
);

export default crons;
