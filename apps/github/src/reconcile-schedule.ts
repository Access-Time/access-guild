/**
 * The one source of the reconciliation schedule: the build registers it as the deployment's
 * cron job, scheduled runs rotate their window by its interval, and hosted acceptance checks
 * the deployment registered exactly it.
 */

/** Route of the reconciliation function, invoked by the cron below and by the operator. */
export const RECONCILE_ROUTE = "api/github/reconcile";

const INTERVAL_MINUTES = 5;

/** How often scheduled runs come; each moves the scan window on by one run's worth of PRs. */
export const RECONCILE_INTERVAL_MS = INTERVAL_MINUTES * 60_000;

/**
 * The cron job as the Build Output API's `config.json` and Vercel's cron listing name it: every
 * five minutes, in UTC. Vercel registers it for the production deployment only; Hobby refuses
 * any schedule more frequent than daily at deploy time, so this needs a Pro or Enterprise team.
 */
export const RECONCILE_CRON = {
  path: `/${RECONCILE_ROUTE}`,
  schedule: `*/${INTERVAL_MINUTES} * * * *`,
} as const;
