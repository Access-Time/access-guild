export const SUPERSEDED_BY_LABEL = "superseded-by";

export const REVIEW_TASK_KIND = "review";
export const EXPLAIN_TASK_KIND = "explain";
export const PULL_REQUEST_TASK_KINDS = [REVIEW_TASK_KIND, EXPLAIN_TASK_KIND] as const;
