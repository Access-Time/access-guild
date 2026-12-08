import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-roles";
import { type RefusalCode, refusal } from "@access-guild/contracts/refusal";
import { api } from "@access-guild/hub/api";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { z } from "zod";

export interface HubIdentity {
  machine: string;
  role: AgentRole;
}

export class HubRefusal extends Error {
  readonly code: RefusalCode;
  readonly reason: string;
  constructor(code: RefusalCode, reason: string) {
    super(`${reason} (${code})`);
    this.code = code;
    this.reason = reason;
  }
}

const identity = z.object({ machine: z.string(), role: z.enum(AGENT_ROLES) });

export async function whoami(hubUrl: string, machineKey: string): Promise<HubIdentity> {
  const client = new ConvexHttpClient(hubUrl, { skipConvexDeploymentUrlCheck: true });
  try {
    return identity.parse(await client.query(api.board.whoami, { machineKey }));
  } catch (error) {
    if (error instanceof ConvexError) {
      const parsed = refusal.safeParse(error.data);
      if (parsed.success) throw new HubRefusal(parsed.data.code, parsed.data.reason);
    }
    throw new Error(`no answer from the hub at ${hubUrl} (${(error as Error).name})`);
  }
}
