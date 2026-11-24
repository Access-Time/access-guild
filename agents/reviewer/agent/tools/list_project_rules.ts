import { defineTool } from "eve/tools";
import { z } from "zod";
import { reviewToolExecutor } from "../../src/review-tools.ts";

/** Read-only review tool over the attempt's pinned snapshot; see src/review-tools.ts. */
export default defineTool({
  description:
    "List the repository's governing project rules (agent guides, coding standards, glossary, ADRs) on the target branch, which are required reading, which this PR changes, and ADR statuses.",
  inputSchema: z.object({}),
  execute: reviewToolExecutor("list_project_rules"),
});
