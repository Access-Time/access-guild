/**
 * Operator evidence commands (`pnpm factory sessions|inspect|prune` call this). They run in a
 * one-off container from the agent's image on the evidence volume, so evidence stays readable
 * when the agent's service is stopped or failing to start. Prints JSON only; evidence is already
 * redacted when it is written, so the store here needs no secrets.
 */
import { configuredRetentionDays, openEvidenceStore } from "./evidence-runtime.ts";

function run(command: string | undefined, reference: string | undefined): unknown {
  const store = openEvidenceStore();
  switch (command) {
    case "list":
      return store.sessions();
    case "show": {
      const sessions = reference ? store.find(reference) : [];
      if (sessions.length === 0) {
        throw new Error(`No evidence for session or attempt "${reference ?? ""}".`);
      }
      return sessions.map((session) => ({ session, events: store.events(session.sessionId) }));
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
