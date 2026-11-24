import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "List the files this pull request changes (merge base to head), with status, line counts and whether each is material code you must read, unreadable, or generated.",
  inputSchema: z.object({}),
  execute: reviewToolExecutor("list_changed_files"),
});
