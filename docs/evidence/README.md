# Evidence

Recorded results from real runs. Files here are synthetic run output (session ids, model ids, replies, check statuses); they never contain credentials. Acceptance runs scan generated evidence for runtime secrets before writing it.

- [factory-foundation/](factory-foundation/acceptance.json): maintained factory runtime acceptance, produced by `pnpm factory verify --restart --provider-failure --retention --evidence docs/evidence/factory-foundation`. `session-N.ndjson` files are the raw Eve session streams; `diagnostics-N.json` files are the reviewer's local diagnostic evidence for the same sessions (`pnpm factory inspect --json`).
- [eve-board-task-execution/](eve-board-task-execution/acceptance.json): hosted Board acceptance of the reviewer's task lifecycle, produced by `pnpm factory board-verify --idle 70 --evidence docs/evidence/eve-board-task-execution` against the team board, with the accepted `review-report.json` (placeholder analysis) and the attempt session's local diagnostics.
- [eve-board-task-execution/bounded-execution/](eve-board-task-execution/bounded-execution/acceptance.json): the same hosted acceptance after execution budgets and ownership checks were added (`--evidence docs/evidence/eve-board-task-execution/bounded-execution`). Its `ownership` section holds the takeover, spent-retries and passed-deadline tasks' threads as the hosted board left them; their stale claims were the acceptance run's own.
- [eve-board-task-execution/recovery/](eve-board-task-execution/recovery/acceptance.json): the same hosted acceptance after interrupted-work recovery was added (`--evidence docs/evidence/eve-board-task-execution/recovery`). Its `recovery` section holds the threads and Eve session references of the stored-report, other-snapshot, stale-report, unavailable-session, killed-mid-attempt and admitted-while-down tasks, and the reviewer's log after the SIGKILL and restart. The crashed stand-ins were the acceptance run writing as the reviewer's own actor.
- [pr-review-analysis/](pr-review-analysis/acceptance.json): real-model general review acceptance, produced by `pnpm factory verify --review --evidence docs/evidence/pr-review-analysis`. `review-N-<fixture>.json` are the synthetic fixture reviews (report, attempt, sessions); `session-N.ndjson` and `diagnostics-N.json` are the hello turn, the first defect review and the tool-boundary probe, including the tools each provider call offered.
- [pr-review-analysis/linked-requirements/](pr-review-analysis/linked-requirements/acceptance.json): the same acceptance after Spec review against linked requirements was added (`pnpm factory verify --review --evidence docs/evidence/pr-review-analysis/linked-requirements`, 52 checks). Besides the general-review fixtures it holds the five Spec evaluations' reports (`review-4` to `review-8`); in `acceptance.json` each evaluation has a `kind: "contract"` check and a separate `kind: "semantic"` check. `session-4` to `session-6` are the Standards, Spec and synthesis sessions of the Standards-PASS/Spec-FAIL evaluation.
- [prototype/](prototype/): exploratory proofs that preceded the factory.

## Prototype evidence

The throwaway prototype source (`prototype/proxy`, `prototype/eve`) was removed after the factory runtime replaced it and passed the same real proxy/Eve boundary checks. The source is recoverable from git history at commit `119bbd9`. The prototype READMEs and RESULTS files below are kept verbatim as the historical record, so the commands they mention refer to that removed source.

| Proof | Result | What replaced it |
| --- | --- | --- |
| [Proxy](prototype/proxy/RESULTS.md) | Streaming, file-tool round trip, seeded spec review and restart on Codex and Claude | Root `compose.yaml` proxy service reusing the same provider-auth volume; `pnpm factory login codex`. The synthetic review smoke client and Claude login were exploratory and are not part of the first release. |
| [Eve hello world](prototype/eve/RESULTS.md) | Real Eve 1.3.0 turn via GPT Sol, 401 for anonymous sessions, history after restart | `agents/reviewer` package and `pnpm factory verify` |

The prototype's local state is not deleted: provider logins stay in Docker volume `access-guild-proxy-poc_auth` (now used by the factory proxy) and prototype Eve history stays in `access-guild-eve-hello-poc_eve-data`.
