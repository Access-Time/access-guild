import { agentModelSettings } from "@access-guild/agent-runtime/model-api";
import { defineAgent } from "eve";

export default defineAgent({
  ...agentModelSettings("reviewer"),
  description:
    "Maps a pull request before it is judged: what each changed module now does, who calls the changed code, and the spots most likely to hide a defect. Use it first on any full review.",
});
