import {
  type AgentView,
  agentFingerprint,
  agentKeyFingerprint,
  agentName,
  agentPublicKey,
  agentRoles,
} from "@access-guild/contracts/agent-pairing";
import type { Board, MessageView } from "@vercel/board";
import { z } from "zod";

/** The profile the bridge writes registry records as: `<bridge principal>+registry`. */
export const REGISTRY_PROFILE = "registry";
/** The registry channel when `BOARD_AGENT_REGISTRY_CHANNEL` is not set. */
export const DEFAULT_REGISTRY_CHANNEL = "agents";

/** The Board calls the registry makes, all as the bridge's `registry` profile. */
export type RegistryBoard = Pick<Board, "me" | "threads" | "post" | "edit" | "label">;

const RECORD_FENCE = "agent-record";
const RECORD_KIND = "agent";
const MAX_PAGES = 20;

const record = z.object({
  schema: z.literal("agent-record/v1"),
  name: agentName,
  roles: agentRoles,
  publicKey: agentPublicKey,
  fingerprint: agentFingerprint,
  pairedAt: z.string(),
  status: z.enum(["active", "revoked", "replaced", "rotated"]),
  changedAt: z.string().optional(),
});
export type AgentRecord = z.infer<typeof record>;

/** A record the bridge's own `registry` actor wrote, with the message that holds it. */
export interface RegistryEntry {
  id: string;
  record: AgentRecord;
  /** The `seen` label: when the key last got a session token. A label anyone may set: display only. */
  lastSeen?: string;
}

export class RegistryConflict extends Error {}

/**
 * The agent registry: one Board message per paired key in the registry channel, written by the
 * bridge as `<bridge principal>+registry`. The record is the message's text, which only its author
 * can edit, so the bridge trusts a record only when that actor wrote it, it is a thread root in the
 * registry channel, and its text parses and matches its own key's fingerprint. Labels (`kind`,
 * `name`, `fingerprint`, `status`, `seen`) only help find and show records: anyone who may label
 * in the channel can change them, so they never decide trust. Revocation edits the text.
 */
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

  /** The trusted records whose labels match `label`, oldest first. */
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
    /** Every trusted record. */
    all: () => find({}),
    /** The trusted records of one machine's name. */
    named: (name: string) => find({ name }),
    /** The trusted record of one key, whatever its status, or null. */
    async key(fingerprint: string): Promise<RegistryEntry | null> {
      const found = await find({ fingerprint });
      return found.find((entry) => entry.record.fingerprint === fingerprint) ?? null;
    },
    /**
     * Writes a new active record under `id`, the one-use identity of what allowed it (a pairing
     * code, or the key it rotates). The same id with another key is a conflict: that code or key
     * was used already.
     */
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
      // The same id with the same write answers the record already made: a retry of this pairing.
      if (!entry || entry.record.publicKey !== added.publicKey) {
        throw new RegistryConflict("already used");
      }
      return entry;
    },
    /** Ends a key: its record's text says so, so no session token is issued for it again. */
    async end(entry: RegistryEntry, status: "revoked" | "replaced" | "rotated", now: Date) {
      const ended: AgentRecord = { ...entry.record, status, changedAt: now.toISOString() };
      await board.edit(entry.id, recordText(ended));
      // The label only shows the status; the text above decides it.
      await board.label(entry.id, { set: { status } }).catch(() => {});
      return { ...entry, record: ended };
    },
    /** Records when a key last got a session token, for display; a failure changes nothing. */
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

/** The record a message holds when the bridge's registry actor wrote it, else null. */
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
