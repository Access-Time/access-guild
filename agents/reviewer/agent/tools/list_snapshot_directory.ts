import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "List one directory of the repository at the PR head or at the target branch (base).",
  inputSchema: z.object({
    path: z.string().optional().describe("Repository-relative directory; omit for the root."),
    side: z
      .enum(["head", "base"])
      .optional()
      .describe(
        "head: the PR's head commit (default). base: the target branch, the baseline for project rules.",
      ),
  }),
  execute: reviewToolExecutor("list_snapshot_directory"),
});
