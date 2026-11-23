/**
 * Operator evidence commands, run inside the reviewer container where the evidence
 * volume and secret mounts live (`pnpm factory sessions|inspect|prune` call this).
 * Prints JSON only; evidence is already redacted when it is written.
 */
import { configuredRetentionDays, openEvidenceStore } from "./evidence-runtime.ts";

function run(command: string | undefined, reference: string | undefined): unknown {
  const store = openEvidenceStore();
  switch (command) {
    case "list":
      return store.sessions();
    case "show": {
      const session = reference ? store.find(reference) : undefined;
      if (!session) throw new Error(`No evidence for session or attempt "${reference ?? ""}".`);
      return { session, events: store.events(session.sessionId) };
    }
    case "prune": {
      const retentionDays = configuredRetentionDays();
      return { retentionDays, ...store.prune({ now: new Date(), retentionDays }) };
    }
    default:
      throw new Error("Usage: evidence-cli.ts list | show <session-or-attempt> | prune");
  }
}

try {
  console.log(JSON.stringify(run(process.argv[2], process.argv[3])));
} catch (error) {
  console.log(JSON.stringify({ error: (error as Error).message }));
  process.exitCode = 1;
}
