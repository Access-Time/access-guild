import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "Read the results the project's CI already reported for the head commit. This is external evidence: the reviewer itself runs no checks.",
  inputSchema: z.object({}),
  execute: reviewToolExecutor("read_ci_evidence"),
});
