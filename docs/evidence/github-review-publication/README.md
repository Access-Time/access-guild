# GitHub review publication evidence

Status: **pending the operator.** No hosted publication and no complete deployed review journey has run yet. This directory holds no run results. Results from the prototype or from rehearsals are not substituted for them.

Only the operator can produce this evidence: it needs the deployed bridge, the installed GitHub App, the team's hosted Board, a controlled repository and the Docker reviewer with its provider login. The commands and their prerequisites are in the [README](../../../README.md#deployed-review-journey).

## Expected contents

| Path | Command | Proves |
| --- | --- | --- |
| `publication-acceptance.json` | `pnpm factory publication-verify … --evidence docs/evidence/github-review-publication` | Watcher wake-up, one COMMENT review on the reviewed commit, the Board publication record, forged completion and wake-up refused |
| `recovery/publication-acceptance.json` | `pnpm factory publication-verify … --recovery … --evidence docs/evidence/github-review-publication/recovery` | A completion with no wake-up published by a scheduled run alone, then found already published |
| `journey/journey-acceptance.json` | `pnpm factory journey-verify … --evidence docs/evidence/github-review-publication/journey` | The whole journey on the seeded PRs, with `intake/` (`bridge-verify`) and `publication-pr-<N>/` (`publication-verify`) beside it |

`journey-verify` reads `recovery/publication-acceptance.json` and the other companion runs' evidence (`docs/evidence/github-review-intake/missed-pr/`, `docs/evidence/eve-board-task-execution/recovery/`, `docs/evidence/factory-foundation/`, `docs/evidence/pr-review-analysis/review-fixes/`). A missing or failing one is a blocker in its result.

## Reading `journey-acceptance.json`

- `kind`: `deployed` for the operator's run. A `rehearsal` file comes from local doubles and is never deployed acceptance.
- `config`: the bridge, repository, team, board, channel, producer, reviewer actor, seeded PRs and the reviewer's model (`model-endpoint/<model>`, from the running image's label).
- `checks`: real-service results. Each PASS or FAIL was observed on GitHub, the hosted Board or the Docker reviewer in this run.
- `blockers`: what this run could not prove: unmet prerequisites, options left out, companion runs without passing evidence and checks nothing supports yet. `outcome` is `PASS` only with no failed check and no blocker.
- `traces`: per completed review task, the attempt, its local Eve sessions (`pnpm factory inspect <attempt>`), the report's SHA-256 and the GitHub review id and URL.
- `faultInjection`: behavior proven only by deterministic tests at public boundaries (GitHub outage, timed-out write, crash before the Board publication record, claim loss, replayed events). These are not results of the run.

Model behavior varies between runs: a seeded defect can be missed in one run and found in the next. Record the run as it came out, failed checks included, and say in the architecture's acceptance status what a rerun changed.
