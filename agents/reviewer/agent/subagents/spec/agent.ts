import { defineAgent } from "eve";
import { agentSettings } from "../../../src/model/agent-settings.ts";

export default defineAgent({
  ...agentSettings(),
  description:
    "Reviews the change against its retrieved requirement sources: decides the scope, assesses every source, and reports missed or contradicted in-scope requirements with exact quotes.",
});
