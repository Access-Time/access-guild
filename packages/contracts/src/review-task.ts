/**
 * Label the GitHub bridge sets on a review task whose head is no longer the PR's head; its value
 * is the head that replaced it. The bridge also cancels the task unless it already completed, so
 * a worker's claim on it ends. A completed superseded task keeps its report but is not a review
 * of the current PR: publication must not deliver it as current. The label is a record, not the
 * guard: publication still compares the reviewed head with GitHub's current head.
 */
export const SUPERSEDED_BY_LABEL = "superseded-by";
