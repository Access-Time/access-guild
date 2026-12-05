import { defineAgent } from "eve";
import { agentSettings } from "../../../src/model/agent-settings.ts";

export default defineAgent({
  ...agentSettings(),
  description:
    "Writes a walkthrough of how the change works and why, for the people who review the PR. It never judges the change.",
});
