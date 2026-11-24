import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "Search text files at the PR head or the target branch for a literal string (or a POSIX extended regular expression with regex: true). Returns up to 200 matching lines.",
  inputSchema: z.object({
    pattern: z.string().describe("Text to find."),
    side: z
      .enum(["head", "base"])
      .optional()
      .describe(
        "head: the PR's head commit (default). base: the target branch, the baseline for project rules.",
      ),
    path: z.string().optional().describe("Limit to this file or directory."),
    regex: z.boolean().optional(),
  }),
  execute: reviewToolExecutor("search_snapshot"),
});
