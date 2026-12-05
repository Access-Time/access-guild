import { defineAgent } from "eve";
import { agentSettings } from "../../../src/model/agent-settings.ts";

export default defineAgent({
  ...agentSettings(),
  description:
    "Reviews the changed code against the project's own rules and for correctness. Reports findings with locations, and assesses every governing rule the PR changes.",
});
