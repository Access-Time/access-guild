import { startBoardRuntime } from "../board-runtime.ts";

/**
 * The reviewer's Board runtime as its own process, for rehearsals of hosted acceptance: the
 * runtime the Eve server starts in the container, configured by the same environment
 * (`BOARD_REVIEW_CHANNEL`, `BOARD_TRUSTED_PRODUCER`, `GITHUB_BRIDGE_URL`, `BRIDGE_KEY_FILE`,
 * `REVIEW_WORKSPACE_DIR`, `PORT` and `EVE_KEY_FILE` of the Eve API), with short leases from
 * `REHEARSAL_LEASE_SECONDS`. It logs to stdout as the container does. SIGKILL ends it without
 * releasing its claim, as a killed container does; SIGTERM stops it as a shutdown does.
 */
const seconds = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const runtime = startBoardRuntime(process.env, {
  leaseSeconds: seconds("REHEARSAL_LEASE_SECONDS", 300),
  claimWaitSeconds: seconds("REHEARSAL_CLAIM_WAIT_SECONDS", 25),
  releasedBackoffMs: 500,
  retryDelayMs: 100,
});
process.once("SIGTERM", () => {
  void (runtime?.stop() ?? Promise.resolve()).then(() => process.exit(0));
});
