import type { SnapshotToolName } from "@access-guild/repository/snapshot-tools";
import { snapshotToolset } from "@access-guild/repository/snapshot-toolset";
import { explainWorkspace } from "./explainer.ts";
import { EXPLAINER } from "./walkthrough-checks.ts";

const toolset = snapshotToolset<typeof EXPLAINER>(() => explainWorkspace.dir());

export const explainTool = (name: SnapshotToolName) => toolset(name, EXPLAINER);
