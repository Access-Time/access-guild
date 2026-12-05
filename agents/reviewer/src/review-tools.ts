import { snapshotToolset } from "@access-guild/repository/snapshot-toolset";
import { reviewWorkspace } from "./reviewer.ts";

export const REVIEW_AGENTS = ["reviewer", "explorer", "standards", "spec"] as const;

export type ReviewAgent = (typeof REVIEW_AGENTS)[number];

export const reviewTool = snapshotToolset<ReviewAgent>(() => reviewWorkspace.dir());
