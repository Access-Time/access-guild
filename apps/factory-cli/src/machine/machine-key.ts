import { join } from "node:path";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { type HubIdentity, HubRefusal } from "../hub/hub-client.ts";
import { agentOf } from "./agents.ts";
import { ensurePrivateDir, replaceSecret } from "./state.ts";

const MACHINE_KEY = /^agm_[A-Za-z0-9_-]{43}$/;

export type Whoami = (hubUrl: string, machineKey: string) => Promise<HubIdentity>;

export interface MachineKeyStore {
  stateDir: string;
  role: AgentRole;
  key: string;
  hub?: { url: string; whoami: Whoami };
}

export async function storeMachineKey(
  store: MachineKeyStore,
): Promise<{ path: string; machine?: string }> {
  const { stateDir, role, hub } = store;
  const key = store.key.trim();
  if (!MACHINE_KEY.test(key)) {
    throw new Error(
      `The ${role} machine key you gave has the wrong form: a machine key is agm_ and 43 more characters, made in the hub's Convex dashboard.`,
    );
  }
  const machine = hub ? await checkWithHub(hub, role, key) : undefined;
  ensurePrivateDir(stateDir);
  ensurePrivateDir(join(stateDir, role));
  const path = join(stateDir, agentOf(role).machineKeyFile);
  replaceSecret(path, `${key}\n`);
  return { path, ...(machine === undefined ? {} : { machine }) };
}

async function checkWithHub(
  hub: NonNullable<MachineKeyStore["hub"]>,
  role: AgentRole,
  key: string,
): Promise<string> {
  let identity: HubIdentity;
  try {
    identity = await hub.whoami(hub.url, key);
  } catch (error) {
    if (error instanceof HubRefusal) {
      throw new Error(`The hub refuses the ${role} machine key: ${error.message}.`);
    }
    throw new Error(`Cannot check the ${role} machine key: ${(error as Error).message}.`);
  }
  if (identity.role !== role) {
    throw new Error(
      `This is the machine key of the ${identity.role} on ${identity.machine}, not the ${role}. Make a ${role} key for this machine in the Convex dashboard.`,
    );
  }
  return identity.machine;
}
