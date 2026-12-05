import { defineAgent } from "eve";
import { agentSettings } from "../../../src/model/agent-settings.ts";

export default defineAgent({
  ...agentSettings(),
  description:
    "Maps a pull request before it is judged: what each changed module now does, who calls the changed code, and the spots most likely to hide a defect. Use it first on any full review.",
});
