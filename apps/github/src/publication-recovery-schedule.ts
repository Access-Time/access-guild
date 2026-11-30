/**
 * The one source of the publication recovery schedule: the build registers it as the
 * deployment's cron job, and hosted acceptance checks the deployment registered exactly it.
 */

/** Route of the publication recovery function, invoked by the cron below and by the operator. */
export const PUBLICATION_RECOVERY_ROUTE = "api/github/publication-recovery";

/**
 * Every five minutes, in UTC, as the Build Output API's `config.json` and Vercel's cron listing
 * name it. Like reconciliation's, it needs a Pro or Enterprise team.
 */
export const PUBLICATION_RECOVERY_CRON = {
  path: `/${PUBLICATION_RECOVERY_ROUTE}`,
  schedule: "*/5 * * * *",
} as const;
