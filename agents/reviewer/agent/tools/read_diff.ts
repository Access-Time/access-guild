import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "Read one changed file's unified diff from the merge base to the head. Long diffs are paged: call again with offset = nextOffset until nextOffset is null.",
  inputSchema: z.object({
    path: z.string().describe("Repository-relative path of a changed file."),
    offset: z.number().int().min(0).optional().describe("Character offset to continue from."),
  }),
  execute: reviewToolExecutor("read_diff"),
});
