import { agentModelSettings } from "@access-guild/agent-runtime/model-api";
import { defineAgent } from "eve";

export default defineAgent({
  ...agentModelSettings("reviewer"),
  description:
    "Reviews the change against its spec, the only requirement: decides the scope, and reports missed or contradicted in-scope requirements with exact quotes from SPEC.",
});
