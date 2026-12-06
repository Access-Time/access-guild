import {
  type AgentView,
  agentFingerprint,
  agentKeyFingerprint,
  agentPublicKey,
  agentRoles,
} from "@access-guild/contracts/agent-pairing";
import { machineName } from "@access-guild/contracts/agent-roles";
import type { Board, MessageView } from "@vercel/board";
import { z } from "zod";

export const REGISTRY_PROFILE = "registry";
export const DEFAULT_REGISTRY_CHANNEL = "agents";

export type RegistryBoard = Pick<Board, "me" | "threads" | "post" | "edit" | "label">;

const RECORD_FENCE = "agent-record";
const RECORD_KIND = "agent";
const MAX_PAGES = 20;

const record = z.object({
  schema: z.literal("agent-record/v1"),
  name: machineName,
  roles: agentRoles,
  publicKey: agentPublicKey,
  fingerprint: agentFingerprint,
  pairedAt: z.string(),
  status: z.enum(["active", "revoked", "replaced", "rotated"]),
  changedAt: z.string().optional(),
});
export type AgentRecord = z.infer<typeof record>;

export interface RegistryEntry {
  id: string;
  record: AgentRecord;
  lastSeen?: string;
}

export class RegistryConflict extends Error {}

export function agentRegistry(board: RegistryBoard, channel: string) {
  let actor: Promise<string> | undefined;
  const own = () => {
    actor ??= board.me().then(
      (me) => me.actor,
      (error: unknown) => {
        actor = undefined;
        throw error;
      },
    );
    return actor;
  };

  async function find(label: Record<string, string>): Promise<RegistryEntry[]> {
    const registry = await own();
    const entries: RegistryEntry[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const found = await board.threads({
        channel,
        label: { kind: RECORD_KIND, ...label },
        limit: 500,
        ...(before ? { before } : {}),
      });
      for (const { message } of found.threads) {
        const entry = trusted(message, registry, channel);
        if (entry) entries.push(entry);
      }
      if (!found.older) break;
      before = found.older;
    }
    return entries.sort((a, b) => a.record.pairedAt.localeCompare(b.record.pairedAt));
  }

  return {
    all: () => find({}),
    named: (name: string) => find({ name }),
    async key(fingerprint: string): Promise<RegistryEntry | null> {
      const found = await find({ fingerprint });
      return found.find((entry) => entry.record.fingerprint === fingerprint) ?? null;
    },
    async add(input: Omit<AgentRecord, "schema" | "fingerprint" | "status">, id: string) {
      const added: AgentRecord = {
        schema: "agent-record/v1",
        ...input,
        fingerprint: agentKeyFingerprint(input.publicKey),
        status: "active",
      };
      let message: MessageView;
      try {
        message = await board.post(channel, {
          text: recordText(added),
          labels: {
            kind: RECORD_KIND,
            name: added.name,
            fingerprint: added.fingerprint,
            status: added.status,
          },
          id,
          noSync: true,
        });
      } catch (error) {
        if ((error as { code?: unknown }).code === "duplicate_id") {
          throw new RegistryConflict("already used");
        }
        throw error;
      }
      const entry = trusted(message, await own(), channel);
      if (!entry || entry.record.publicKey !== added.publicKey) {
        throw new RegistryConflict("already used");
      }
      return entry;
    },
    async end(entry: RegistryEntry, status: "revoked" | "replaced" | "rotated", now: Date) {
      const ended: AgentRecord = { ...entry.record, status, changedAt: now.toISOString() };
      await board.edit(entry.id, recordText(ended));
      await board.label(entry.id, { set: { status } }).catch(() => {});
      return { ...entry, record: ended };
    },
    async seen(entry: RegistryEntry, now: Date) {
      await board.label(entry.id, { set: { seen: now.toISOString() } }).catch(() => {});
    },
  };
}

export type AgentRegistry = ReturnType<typeof agentRegistry>;

export function agentViewOf(entry: RegistryEntry): AgentView {
  const { name, roles, fingerprint, pairedAt, status } = entry.record;
  return {
    name,
    roles,
    fingerprint,
    pairedAt,
    status,
    ...(entry.lastSeen ? { lastSeen: entry.lastSeen } : {}),
  };
}

function recordText(value: AgentRecord): string {
  return [
    `Agent ${value.name} (${value.roles.join(", ")}), key ${value.fingerprint}: ${value.status}.`,
    "",
    `\`\`\`${RECORD_FENCE}`,
    JSON.stringify(value),
    "```",
  ].join("\n");
}

function trusted(message: MessageView, registry: string, channel: string): RegistryEntry | null {
  if (message.by?.actor !== registry || message.re !== null || message.channel !== channel) {
    return null;
  }
  if (message.deleted || message.from !== null) return null;
  const fence = new RegExp(`^\`\`\`${RECORD_FENCE}\\n(.+)\\n\`\`\`$`, "m").exec(message.text);
  if (!fence?.[1]) return null;
  let parsed: AgentRecord;
  try {
    parsed = record.parse(JSON.parse(fence[1]));
  } catch {
    return null;
  }
  if (agentKeyFingerprint(parsed.publicKey) !== parsed.fingerprint) return null;
  const seen = message.labels?.seen;
  return { id: message.id, record: parsed, ...(seen ? { lastSeen: seen } : {}) };
}
