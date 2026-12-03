import { createDiagnostics } from "@access-guild/agent-runtime/diagnostics";
import {
  configuredRetentionDays,
  openEvidenceStore,
} from "@access-guild/agent-runtime/evidence-runtime";
import { defineInstrumentation } from "eve/instrumentation";
import { evidenceSecretFiles } from "../../src/credentials.ts";

const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
const store = openEvidenceStore(evidenceSecretFiles());

/**
 * Durable local diagnostic evidence for every reviewer session: lifecycle, model runs,
 * tool requests/results, replies and classified failures. The store redacts runtime
 * secrets; configured retention runs at startup and hourly.
 */
export default defineInstrumentation({
  // Operator-private local evidence keeps content: tool inputs/results and replies.
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
  setup: () => {
    // An invalid retention setting is a configuration failure: refuse to start.
    const retentionDays = configuredRetentionDays();
    const applyRetention = () => {
      try {
        const { removed, kept } = store.prune({ now: new Date(), retentionDays });
        console.log(
          `[diagnostics] retention ${retentionDays}d: removed ${removed.length} expired session(s), kept ${kept}`,
        );
      } catch (error) {
        console.error(`[diagnostics] retention failure: ${(error as Error).message}`);
      }
    };
    applyRetention();
    setInterval(applyRetention, RETENTION_INTERVAL_MS).unref();
  },
  events: createDiagnostics(store).events,
});
