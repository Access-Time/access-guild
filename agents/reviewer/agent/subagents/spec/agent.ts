import { agentModelSettings } from "@access-guild/agent-runtime/model-api";
import { defineAgent } from "eve";

export default defineAgent({
  ...agentModelSettings("reviewer"),
  description:
    "Reviews the change against its retrieved requirement sources: decides the scope, assesses every source, and reports missed or contradicted in-scope requirements with exact quotes.",
});
