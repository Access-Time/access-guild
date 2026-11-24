import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "Read lines of a file at the PR head or at the target branch (base). Use it for surrounding code, callers and project rules. Returns at most 800 lines per call; page with startLine.",
  inputSchema: z.object({
    path: z.string().describe("Repository-relative file path."),
    side: z
      .enum(["head", "base"])
      .optional()
      .describe(
        "head: the PR's head commit (default). base: the target branch, the baseline for project rules.",
      ),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  }),
  execute: reviewToolExecutor("read_snapshot_file"),
});
