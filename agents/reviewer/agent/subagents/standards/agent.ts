import { agentModelSettings } from "@access-guild/agent-runtime/model-api";
import { defineAgent } from "eve";

export default defineAgent({
  ...agentModelSettings("reviewer"),
  description:
    "Reviews the changed code against the project's own rules and for correctness. Reports findings with locations, and assesses every governing rule the PR changes.",
});
