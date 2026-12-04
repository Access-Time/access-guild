import { z } from "zod";

export const CONTAINER_CONTROL_DIR = "/run/control";
export const INTENT_FILE = "intent.json";
export const CONTAINER_STATE_FILE = "/tmp/agent-state.json";

export const agentIntent = z
  .object({
    intent: z.enum(["running", "paused"]),
    held: z.enum(["finish", "release"]).default("finish"),
    at: z.string(),
  })
  .strict();
export type AgentIntent = z.infer<typeof agentIntent>;

export const RUNNING_INTENT: AgentIntent = { intent: "running", held: "finish", at: "default" };

export const AGENT_STATES = [
  "starting",
  "blocked",
  "running",
  "off",
  "draining",
  "paused",
  "stopped",
] as const;
export type AgentState = (typeof AGENT_STATES)[number];

export const agentStatus = z.object({
  state: z.enum(AGENT_STATES),
  since: z.string(),
  intentAt: z.string(),
  problems: z.array(z.string()).default([]),
});
export type AgentStatus = z.infer<typeof agentStatus>;
