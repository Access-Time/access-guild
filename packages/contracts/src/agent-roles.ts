import { z } from "zod";

export const AGENT_ROLES = ["reviewer", "explainer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const agentRole = z.enum(AGENT_ROLES);

export const machineName = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
    "a machine name is 1 to 40 lowercase letters, digits and inner hyphens",
  );
