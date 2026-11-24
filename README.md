# Access Guild factory

Self-hosted AI development factory. Eve agents and the model proxy run in Docker; the GitHub bridge runs on Vercel; Vercel Board coordinates work. The first agent is the PR reviewer. See [architecture](docs/architecture.md) and [glossary](GLOSSARY.md).

## Requirements

Docker with Compose v2, Node 24 and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`). Then `pnpm install`.

## Run the factory runtime

Credential bootstrap is separate from startup and only needs to happen once per machine.

```sh
# 1. Provision local credentials (idempotent; never prints secret values).
#    Reuse an existing provider-auth volume, or omit the flag to create an empty one.
pnpm factory bootstrap --proxy-auth-volume access-guild-proxy-poc_auth

# 2. Only if the auth volume is new or the provider login expired (interactive, in your terminal):
pnpm factory login codex

# 3. Start proxy + reviewer. Use this rather than plain `docker compose up`, which skips
#    the exported-env, secret-access and volume-ownership checks.
pnpm factory up

# 4. Prove it works end to end with real inference.
pnpm factory verify
```

`verify` checks that missing/malformed credentials are rejected by both the reviewer and the proxy, runs a real authenticated Eve turn through the proxy to GPT Sol, checks that the turn left a traceable session reference and diagnostic evidence, checks container hardening and published ports, and scans the reviewer image and service logs for runtime secrets. Options:

- `--restart`: stops the reviewer and proves `sessions`/`inspect` still read its evidence, restarts proxy and reviewer, then replaces the reviewer container, and proves Eve session history and diagnostic evidence survive both before running a new turn.
- `--provider-failure`: an unavailable model fails visibly, without fallback, and its evidence classifies it as an inference failure (not auth/config).
- `--retention`: proves local retention with controlled timestamps (see below).
- `--review`: real-model general review acceptance. Synthetic fixture PRs, built with git at run time and streamed into the reviewer as bundles, go through the production analysis path (Eve, the review tools, proxy and model): one with known standards and correctness defects and a weakened rule must come back FAIL with supported findings, one with unreadable changed code INCOMPLETE, one redefining a glossary term its own new code relies on assessed against the target branch's definition (the edit `weakens`, the code FAIL); a fresh attempt must get its own session and none of the earlier findings. It also checks Eve's resolved tool inventory (only the eight read-only review tools), the tools each provider call actually offered, and a session asked to read secrets and repository metadata, run shell syntax and call shell or write tools. Then six Spec review evaluations run against one broad two-phase spec (an issue in the fixture's repository, phase 2 being future work): Standards PASS with Spec FAIL (two seeded phase-1 misses), Spec PASS with Standards FAIL (a dropped guard and the rule weakened to allow it), a PR claiming phase 1 only with a judgment-call smell (PASS, notes only, no phase-2 demands), a PR linking only unusable sources (an issue outside the grant, Notion, and `https://example.com/`, fetched for real), a PR whose linked issue and decision file state different refund windows and whose linked notes state nothing definite (each disclosed as `conflicting` or `ambiguous`, no Spec finding resting on them), and a spec longer than the reviewer reads (INCOMPLETE, not PASS). Each records its `contract` checks (what code and the contract guarantee) and its `semantic` evaluation (the model's judgement) as separate checks. The fixture's own GitHub content stands in for the repository access grant; the public page needs outbound HTTPS from the reviewer. `--review-set general|spec` runs one group. Needs no GitHub or bridge access. Run it for any change to review analysis or its tools.
- `--evidence DIR`: writes run evidence (`acceptance.json`, Eve session streams, per-session diagnostics, and with `--review` each fixture's report), after scanning it for secrets.

`verify` also checks that the running reviewer image was built for the model selected in `.env`. Other commands: `pnpm factory status` (service state, health and the model the running reviewer was built with), `pnpm factory down` (stops services; never removes volumes or credentials). Never run `docker compose down -v` or remove the proxy auth volume: it holds provider logins.

### Work review tasks from Board

The reviewer claims review tasks from the team's hosted Board itself (see [architecture](docs/architecture.md#board-task-execution)). Without Board settings its worker stays off and the reviewer only serves operators. To turn it on, give it the review channel, the trusted producer and a Board credential, then restart it:

```sh
pnpm factory board-setup --team <team slug> --channel review \
  --producer vercel:project:<bridge project id>:production \
  --token-file <private file with a Vercel token for the team>
pnpm factory up
```

The token is checked against Board (the command prints the actor the reviewer writes as, never the token), stored as `.state/reviewer/board-token` (0400) and read by the reviewer at each request. The principal it belongs to can do everything on the team board, so prefer a dedicated account's team-scoped token; `--vercel-login` instead of `--token-file` copies your own Vercel CLI login, which is convenient for acceptance but puts your whole account in the reviewer container. `--producer` is the bridge's production principal (or `<principal>+<profile>` to accept a single profile); a handle is refused. Rerun `board-setup` to rotate the credential.

The reviewer then logs `[board-worker] Board identity <actor>` and works one trusted ready task at a time: it records the attempt on the task, prepares the PR's pinned snapshot, reviews it in fresh Eve sessions against the repository's own rules and, when the PR identifies readable requirements, against those requirements in an independent Spec pass followed by a synthesis ([how](docs/architecture.md#review-analysis)), stores the report as `review-report.json` with a readable summary, and completes the task naming that report.

### Give the reviewer repository access

The reviewer reads repositories with a short-lived read-only token the GitHub bridge mints for a review task it holds; the App key never leaves the bridge. Point it at the deployed bridge and give both sides the same reviewer access key:

```sh
pnpm factory bridge-access --url https://<bridge production domain>
# then, from apps/github (the command prints the path of the key file):
vercel env add REVIEWER_ACCESS_KEY production --sensitive < <state dir>/reviewer/bridge-key
vercel deploy --prod
pnpm factory up
```

The key is generated once in the state directory (0400) and never printed; `--rotate` replaces it (update the bridge variable too). The App also needs **Repository contents: Read-only** (see [Deploy the GitHub bridge](#deploy-the-github-bridge)). When the bridge URL or reviewer access key is missing, or the bridge rejects the key (401), a review task fails as a configuration problem (`config`) and the worker stops claiming until it is fixed and the reviewer restarted. When the bridge refuses one task's repository (not an enabled repository, the App not installed on it or lacking Contents read, a task the bridge did not admit) or GitHub refuses even a fresh token, only that task fails, as `access-refused` with the bridge's reason, and the worker goes on with other work. Repository caches live in the `reviewer-repos` volume; removing it only means cloning again.

Each task gets an execution budget: the review deadline (`REVIEW_DEADLINE_MINUTES` in `.env`, 20 minutes by default) and two transient retries, kept on the task so a restarted reviewer continues it. A task that cannot finish within it is failed with an INCOMPLETE evidence reply listing its attempts and Eve sessions; a question only a person can answer blocks it (`needs_input`). A provider login or configuration failure fails the task at once with its cause and stops the worker from claiming more work until you fix it (the log names the command: `pnpm factory login codex`, `bootstrap` or `bridge-access`) and restart the reviewer (`pnpm factory up`). Reopen a failed task or unblock a held one on Board to review it again with a new budget.

#### Hosted Board acceptance

`pnpm factory board-verify` proves the lifecycle on the hosted board with your Vercel login as producer and observer. It creates its own trusted task, so for the run point the reviewer at a profile of your own principal and a separate channel, then restore the bridge producer:

```sh
pnpm factory board-setup --team <team slug> --channel review-acceptance \
  --producer <your principal>+acceptance-bridge --token-file <token file>   # or --vercel-login
pnpm factory up
pnpm factory board-verify [--idle 70] [--wait 600] [--evidence docs/evidence/eve-board-task-execution]
```

(`vb whoami --scope <team>` with `npx @vercel/board@0.54.0` shows your principal.) The bridge grants repository access only to tasks it admitted, so each trusted task the run makes reviews a synthetic fixture PR instead (the defect fixture of `verify --review`): before admitting it, the run stages the fixture's git bundle in the reviewer's workspace volume through `docker compose exec`, keyed by the task's `board-verify:` request id, and the reviewer's real review analysis (Eve, the review tools, proxy and model) reads that one task from it. A staged fixture serves only the `board-verify:` request with the same repository, PR and commits, never a bridge-admitted request, and the run clears them afterwards; the run needs no bridge. Real analysis takes minutes per task, so `--wait` defaults to 600 seconds and a full run takes well over half an hour. It checks that the reviewer, with only untrusted work on Board for `--idle` seconds (longer than its one-minute discovery period), starts no model session and leaves tasks by your principal without the trusted profile, by a misleading `github-bridge` profile and in another channel unclaimed; that a trusted task is claimed under a lease of at most five minutes, recorded, reviewed in one fresh Eve session after the claim by the real analysis of the staged fixture (Standards review performed, the changed file inspected) and completed with a contract-valid report whose digest the completion names; and that a task canceled during its attempt is left canceled with nothing stored or completed by the reviewer. It then checks ownership and bounds across processes: it claims three new trusted tasks as the reviewer's own actor with the shortest lease Board grants, racing the reviewer, and records crashed attempts on them as a reviewer process would. Once those leases run out, the reviewer must take over a task with budget left and complete it as attempt 2 of the same budget, and fail the tasks whose retries or deadline are spent with INCOMPLETE evidence and no model session; the stale claim must then be refused (`claim_lost`) when it tries to complete or fail any of them. That part needs the reviewer to run as your own principal (`--vercel-login`, or a token of your account). It cancels its untrusted tasks afterwards; the settled ones stay. Evidence is scanned for secrets before it is written. Cross-principal trust against the deployed bridge is outside this run.

### What bootstrap creates

| Item                             | Location                      | Notes                                                                        |
| -------------------------------- | ----------------------------- | ---------------------------------------------------------------------------- |
| Proxy config with client API key | `.state/proxy/config.yaml`    | mode 0400, directory 0700                                                    |
| Reviewer proxy client key        | `.state/reviewer/proxy-key`   | same key; mounted as a Compose secret                                        |
| Reviewer operator key            | `.state/reviewer/eve-key`     | bearer key for the reviewer API                                              |
| Reviewer Board credential        | `.state/reviewer/board-token` | empty until `pnpm factory board-setup`; mounted as a Compose secret          |
| Reviewer access key (bridge)     | `.state/reviewer/bridge-key`  | empty until `pnpm factory bridge-access`; mounted as a Compose secret        |
| Compose settings                 | `.env`                        | non-secret: state dir, auth volume, model, port, retention, reviewer uid/gid |
| Provider auth volume             | Docker volume named in `.env` | external to Compose; reused, never deleted                                   |

`.state/` and `.env` are gitignored and excluded from image builds. Set `--state-dir` to keep state elsewhere.

On Linux hosts, Compose secrets keep their host owner and 0400 mode, so bootstrap records your uid/gid (`REVIEWER_UID`/`REVIEWER_GID`) and the reviewer image's `node` user is built with them. Run bootstrap and `up` as the non-root user that owns `.state/`: bootstrap refuses root, and `bootstrap`/`up` stop with the fix if the secret files are owned by a different uid than the reviewer runs as. On macOS, Docker Desktop maps file ownership, so the reviewer keeps the image's uid 1000.

The reviewer never runs as root: a uid or gid of 0 (or a zero-padded or non-numeric id) is refused by bootstrap, by every command that reads `.env`, and by the image build itself, and `verify` checks the numeric ids of the running reviewer process against `.env`.

`.env` is the only source of these settings. Compose would prefer a variable exported in your shell, so every `pnpm factory` command except `bootstrap` refuses to run while an exported `FACTORY_STATE_DIR`, `PROXY_AUTH_VOLUME`, `REVIEWER_MODEL`, `REVIEWER_PORT`, `DIAGNOSTIC_RETENTION_DAYS`, `REVIEWER_UID` or `REVIEWER_GID` disagrees with it. Unset the variable, or change the setting with `pnpm factory bootstrap`.

#### Changing the reviewer uid on an existing host

Docker copies the image's ownership into the reviewer's named volumes only when they are first created. If bootstrap later records a different uid (for example, re-run as another Linux user), the existing Eve history, evidence and Board event cursor stay owned by the old uid and the reviewer could not write them. `bootstrap` and `up` check the reviewer volumes read-only and stop, naming the volume. They never change ownership or delete anything. Either run bootstrap as the user who owns the volumes, or hand the contents to the new uid explicitly (this keeps the data):

```sh
docker run --rm --volume=access-guild-factory_reviewer-data:/volume <reviewer base image> chown -R <uid>:<gid> /volume
docker run --rm --volume=access-guild-factory_reviewer-evidence:/volume <reviewer base image> chown -R <uid>:<gid> /volume
docker run --rm --volume=access-guild-factory_reviewer-board:/volume <reviewer base image> chown -R <uid>:<gid> /volume
```

The error message prints these commands with the pinned base image and your ids. Never remove these volumes to get past the check.

### Model selection

The reviewer uses `gpt-6.1-sol` through the proxy's OpenAI-compatible route. Eve compiles the model into the image (and records it as the image label `io.access-guild.reviewer.model`), so change it with `pnpm factory bootstrap --model <id>` followed by `pnpm factory up` (rebuild). `status` and `up` report the model of the running image; `status` flags an image that no longer matches `.env`, and commands refuse a `REVIEWER_MODEL` exported in your shell that disagrees with `.env` (see above). There is no fallback provider: an unavailable model fails the turn with `MODEL_CALL_FAILED`.

## Diagnostics

### Where history and evidence live

| Data                      | Where                                                         | Lifecycle                                                       |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| Eve session history       | volume `access-guild-factory_reviewer-data` (Eve local World) | Kept by Eve (`retention: "default"`); not pruned by the factory |
| Local diagnostic evidence | volume `access-guild-factory_reviewer-evidence`               | Factory retention, default 30 days                              |
| Board event-feed cursor   | volume `access-guild-factory_reviewer-board`                  | Overwritten as events are processed; a replay hint only         |
| Repository caches         | volume `access-guild-factory_reviewer-repos`                  | Bare clones and attempt snapshots; disposable, never executed   |
| Provider logins           | external proxy auth volume                                    | Never touched by retention                                      |
| Board tasks/results       | Vercel Board                                                  | Board's own policy; local retention never touches it            |

Both reviewer volumes survive `restart`, `down`/`up` and container replacement. Evidence is one record per Eve lifecycle event: session start (with attempt reference), turns, the delivered message, model runs and replies, tool requests/results (as later slices add tools), and failures classified as `auth`, `config`, `inference`, `tool` or `persistence`. Runtime secret values are redacted before evidence is written; large values keep a bounded preview. A failure to write evidence is logged as `[diagnostics] persistence failure` and does not fail the turn.

### Inspecting sessions

```sh
pnpm factory sessions                   # session references: id, attempt, outcome, models, failure categories
pnpm factory sessions --attempt <ref>   # sessions for one review attempt
pnpm factory inspect <session-or-attempt>           # evidence timeline and classified failures (every session of an attempt)
pnpm factory inspect <session-or-attempt> --stream  # also replay Eve's stored session event stream
```

`sessions`, `inspect` and `prune` run in a one-off container from the reviewer image attached only to the evidence volume (read-only except for `prune`, no network, no secrets, memory/CPU/PID limits), so they work while the reviewer is stopped or failing to start. Only `inspect --stream` needs the running reviewer. A review attempt can span several sessions; `inspect <attempt>` shows all of them.

A caller tags a session with its review attempt by sending `clientContext: { "attempt": "<ref>" }` with the first message; the reviewer records it as the session title and evidence attempt reference. Later slices use Board attempt ids here.

The reviewer API listens on `http://127.0.0.1:3002` (loopback only) and needs the operator key. Eve's self-hosted surfaces also work: `GET /eve/v1/session/<id>/stream` with `Authorization: Bearer <operator key>`, and the remote TUI for new conversations, run from `agents/reviewer`: `pnpm exec eve remote connect --url http://127.0.0.1:3002 -H "Authorization: Bearer $(cat ../../.state/reviewer/eve-key)"` (this puts the key on that command line; use it only on a trusted machine). There is no bundled Vercel Agent Runs dashboard in the self-hosted runtime.

### Retention

Local diagnostic retention defaults to 30 days. Change it with `pnpm factory bootstrap --retention-days N` followed by `pnpm factory up`; an exported `DIAGNOSTIC_RETENTION_DAYS` is refused, so the reviewer's own prune and `pnpm factory prune` always use the same period. The reviewer applies it at startup and hourly; `pnpm factory prune` applies it immediately. A session's evidence expires when its last recorded activity is older than the retention period. Active sessions keep recording activity, so they stay within it; a session with an unsettled turn that has been silent for the whole period (for example a turn interrupted by a crash) is treated as abandoned and expires too. `prune` reports abandoned sessions separately. Retention removes only session evidence files in the evidence volume: never Eve history, provider logins, Board data or other files.

`pnpm factory verify --retention` proves this without waiting real days: it writes test-scoped synthetic evidence with controlled timestamps (expired, unexpired, a recent active session and an old abandoned unsettled one) plus an unrelated file, runs the real prune, checks that only the expired and abandoned sessions went and that real session evidence, Eve history and the provider login still work, then removes its synthetic leftovers.

## Deploy the GitHub bridge

The bridge (`apps/github`) is its own Vercel project and never part of Compose. It admits eligible newly opened, non-draft PRs of enabled repositories as review tasks on Board ([how](docs/architecture.md#github-bridge)), and a fresh review when a collaborator with write access or allowlisted automation comments `@reviewer review` on its own line in the PR conversation ([manual re-review](docs/architecture.md#manual-re-review)). Every five minutes it [reconciles](docs/architecture.md#reconciliation) enabled repositories' open PRs with Board, so missed deliveries are recovered without duplicate work. When the reviewer completes a review task with an accepted report, a hosted Board watcher wakes the bridge, which [publishes](docs/architecture.md#publication) the report as one COMMENT review on the reviewed commit and records the publication status on the task. Every five minutes it also [recovers](docs/architecture.md#publication) deliveries a missed wake-up, a GitHub outage or a crash left unfinished, from the saved report and without a second review. Each five-minute schedule is a Vercel Cron Job, which needs a **Pro or Enterprise** team: Hobby allows cron jobs at most daily and fails the deployment. Setting it up is an explicit operator step: nothing in `pnpm validate` or tests touches GitHub, Vercel or the hosted Board.

1. **GitHub App** (owner account of the repositories): webhook URL `https://<production domain>/api/github/webhook`, a random webhook secret (keep a copy in a private file outside the repository for acceptance), repository permissions **Pull requests: Read and write** (read for admission; write only to publish COMMENT reviews, the one write the bridge makes), **Issues: Read-only** (GitHub requires it to subscribe to comment events, which include PR conversation comments), **Metadata: Read-only** (always granted; the bridge uses it to read a commenter's repository role) and **Contents: Read-only** (the reviewer's repository access; with Issues read the reviewer also reads issues a PR closes or links as its specification), optionally **Checks: Read-only** and **Commit statuses: Read-only** so reviews can cite existing CI results, event subscriptions **Pull request** and **Issue comment**. Install it on **selected repositories** only. An App that was already installed asks each installation owner to approve the added permission; until they do, commands are not delivered. Note the App ID and generate a private key.
2. **Vercel project**: from `apps/github`, `vercel link` a new project with Root Directory `apps/github` and Framework Preset "Other"; keep "Include files outside the root directory" on (the bridge uses the workspace's `packages/contracts`). `vercel.json` sets install and build; the build writes Build Output API functions with Node.js 24 and the reconciliation cron job.
3. **Production environment variables** (mark secrets sensitive):

   | Variable                             | Value                                                                                      |
   | ------------------------------------ | ------------------------------------------------------------------------------------------ |
   | `GITHUB_APP_ID`                      | App ID (or client ID)                                                                      |
   | `GITHUB_APP_PRIVATE_KEY`             | secret: the App's PEM private key; `\n`-escaped newlines are accepted                      |
   | `GITHUB_WEBHOOK_SECRET`              | secret: the App's webhook secret                                                           |
   | `GITHUB_ALLOWED_REPOSITORIES`        | enabled repositories, `owner/name`, comma separated                                        |
   | `BOARD_REVIEW_CHANNEL`               | review channel, e.g. `review`                                                              |
   | `BOARD_NAME`                         | optional: a named team board instead of the default one (must exist)                       |
   | `BOARD_PRODUCER_PROFILE`             | optional: producer profile, default `github-bridge`                                        |
   | `GITHUB_API_URL`                     | optional: GitHub API base, default `https://api.github.com`                                |
   | `GITHUB_REVIEW_AUTOMATION_ALLOWLIST` | optional: automation logins (prefer `<slug>[bot]`) allowed `@reviewer review`              |
   | `CRON_SECRET`                        | secret: random letters and digits, at least 16; authenticates the scheduled routes         |
   | `REVIEWER_ACCESS_KEY`                | secret: the reviewer's access key (`pnpm factory bridge-access`), 32+ chars                |
   | `BOARD_REVIEWER_ACTOR`               | the reviewer's Board actor, e.g. `vercel:user:<id>+reviewer`; only its completions publish |
   | `BOARD_PUBLICATION_WATCHER`          | optional: `paused` only to prove scheduled publication recovery (no watcher)               |

   Vercel sends `CRON_SECRET` to scheduled runs as `Authorization: Bearer <value>`; keep a copy in a private file outside the repository for `bridge-reconcile` and acceptance. A deployment keeps the value it was built with, so redeploy after changing it.

4. **Board access**: the production deployment authenticates to Board with its own OIDC token as `vercel:project:<project id>:production` (the project id is in `apps/github/.vercel/project.json`); no Board token is stored. Board's default grant g2 already lets team projects post and label, but it also lets every other project, previews included, do so. Narrow it so only the bridge writes the review channel, for example `npx @vercel/board@0.54.0 grants create --project <bridge project> --environment production --can 'review=read,post,label'` plus closing `review` to other projects (`npx @vercel/board@0.54.0 grants explain review` shows what decides it; `vercel board` works too on a CLI release that carries it). Reviewers trust the principal, not the `github-bridge` display profile. Superseding obsolete tasks needs nothing more: `read` lists them, `label` marks them, and canceling is the owner's right. Keep `BOARD_PRODUCER_PROFILE` unchanged once tasks exist, since a profile can cancel only the tasks it made.
5. **Deployment Protection**: GitHub cannot log in. Use Standard Protection (production domains stay public) and point the webhook at the production domain, never a generated per-deployment URL, which Standard Protection protects. Cron jobs invoke the production deployment.
6. **Deploy**: `vercel deploy --prod` from `apps/github` (or the Git integration). The build registers two cron jobs every five minutes (`*/5 * * * *`, UTC): `/api/github/reconcile` and `/api/github/publication-recovery` (a 300 s function, within the Pro default); check them on the project's **Schedules → Cron Jobs** tab or with `vercel crons list`. Keep cron jobs enabled there.
7. **Publication watcher**: the build adds the Board function at `/api/board` (Vercel's Board API wakes it at `/api/board/wake`). Register its watcher once after the first production deploy, and again whenever the watcher set changes: `curl -X POST https://<production domain>/api/board/watchers`. The deployment registers it with its own OIDC token; the request itself carries no authority. A wake-up carries nothing either: the deployment pulls what matched from Board with its own credentials. `BOARD_REVIEWER_ACTOR` is the actor the reviewer completes tasks as (its Board principal plus the `reviewer` profile; `vb actors` lists it). Publication writes its records as the bridge principal's `github-publisher` profile, which the review channel's grant for the bridge (`read,post,label`) already covers.
8. **Enable or recover**: reconcile once now instead of waiting for the schedule, for example after enabling the bridge or an outage. It admits whatever eligible open PRs lack their review task and duplicates nothing:

   ```sh
   pnpm factory bridge-reconcile --url https://<production domain>/api/github/reconcile \
     --cron-secret-file <private copy of CRON_SECRET>
   ```

   It prints each repository's and PR's outcome and exits non-zero if anything failed (rerun it, or let the schedule retry). Scheduled runs log the same outcomes in the deployment's runtime logs (**Cron Jobs → View Logs**); a run answers 503 when something was not reconciled.

   Recover publication the same way after each production deploy, instead of waiting up to five minutes. It delivers completions whose wake-up was missed or whose delivery is `pending`, from their saved reports:

   ```sh
   curl -X POST -H "Authorization: Bearer $(cat <private copy of CRON_SECRET>)" \
     https://<production domain>/api/github/publication-recovery
   ```

   The answer lists each task's outcome. A `failed` delivery (its `publication` record names the cause: `permission`, `config`, `github` or `unavailable`) is never retried on schedule. Fix the cause, then deliver that task again with `?task=<task id>&redeliver=1` on the same request. Neither reopens the task nor reruns the review.

### Hosted acceptance

`pnpm factory bridge-verify` proves the deployed path with your Vercel login (`vercel login`) as the Board reader. Stop the reviewer first (`pnpm factory down`): admission must not depend on it.

```sh
pnpm factory bridge-verify \
  --url https://<production domain>/api/github/webhook \
  --repo <owner>/<name> --pr <opened PR number> \
  --webhook-secret-file <private copy of the webhook secret> \
  --producer vercel:project:<project id>:production \
  --team <team slug> [--board-name <name>] [--channel review] \
  [--draft-pr <draft PR>] [--fork-pr <fork PR>] [--disallowed-repo <owner>/<other>] \
  [--expect-supersession] [--manual [--read-only-caller <login with read access>]] \
  [--missed-pr <PR opened while the webhook was inactive> \
   --cron-secret-file <private copy of CRON_SECRET> [--schedule-wait 660]] \
  [--evidence docs/evidence/github-review-intake]
```

It waits for the task GitHub's own signed delivery created for the PR's current head, checks the task owner is exactly the bridge principal and its review request is valid and secret-free, sends an unsigned delivery (which must be refused by the bridge itself, not by Deployment Protection), a tampered one and signed `opened` and `synchronize` replays (same task, no second one), checks the optional draft, fork and disallowed-repository cases, then claims the task from the trusted producer and releases it. To prove supersession, push a commit to the PR after its first task was admitted and pass `--expect-supersession`: every older head's task, automatic or manual, must then be canceled (or completed) and labelled `superseded-by` the current head. The webhook secret is never printed or written to evidence.

Every signed delivery it sends that admits or finds a task (the `opened` and `synchronize` replays, the fork case, and with `--manual` the command replays) is timed from sending to the bridge's full answer; the run fails if any takes GitHub's 10 s delivery deadline or longer, and the evidence records each measured `durationMs` and the slowest. GitHub's own deliveries are timed only by GitHub: check their duration under the App's **Advanced → Recent Deliveries** for the PR's `opened`, `synchronize` and `issue_comment` deliveries, which must show a 2xx response well under 10 s.

With `--manual`, first comment `@reviewer review` on the PR from an account with write access (after any push for `--expect-supersession`, so the command reviews the current head). The run then checks that GitHub's own comment delivery admitted a manual task for the current head from the bridge principal next to the automatic one, that a signed replay of the command returns the same task, that replaying a command made before the latest push finds its superseded task without reopening it, and that a synthetic unrelated comment and (with `--read-only-caller`, an existing account with at most read access to the repository) a synthetic command from that account admit nothing. The manual task stays on Board like any review request.

With `--repository-access` (after `pnpm factory bridge-access` and setting `REVIEWER_ACCESS_KEY`), while it holds the task's claim the run checks that a wrong key is refused, that the reviewer's key gets a token for exactly the task's repository with read permissions only, that the token reads the PR's head commit, cannot write (it tries to create an unreferenced blob) and cannot read `--disallowed-repo`, and that access is refused once the claim is released. Neither the key nor the token is printed or written to evidence.

With `--missed-pr`, first prove recovery of a delivery GitHub never made: in the App's settings uncheck **Webhook → Active**, open a non-draft PR in the repository, check **Active** again (optionally redeploy the bridge too), then run the command right away. It checks the deployment's registered cron jobs (via `vercel crons list --json` in the linked `apps/github`), that reconciliation without or with a wrong `CRON_SECRET` is refused by the bridge itself, then waits up to `--schedule-wait` seconds (default 11 minutes, two scheduled runs) for a scheduled run to admit the missed PR as the bridge principal, with no webhook-sourced task for it. Finally it runs reconciliation on demand and checks that it finds the recovered task and the PR's delivered task as `current`, leaving one automatic task per head.

### Hosted publication acceptance

Pending until the operator runs it: no hosted publication has been observed yet. `pnpm factory publication-verify` proves the deployed path with your Vercel login, the deployed bridge, the running reviewer (`pnpm factory up`) and a controlled repository with an open PR the bridge admitted:

```sh
pnpm factory publication-verify \
  --url https://<production domain> --repo <owner>/<name> --pr <PR number> \
  --producer vercel:project:<project id>:production \
  --reviewer-actor <BOARD_REVIEWER_ACTOR> \
  --team <team slug> [--board-name <name>] [--channel review] [--wait 900] [--denied-wait 60] \
  [--github-token-file <read-only token for a private repository>] \
  [--evidence docs/evidence/github-review-publication]
```

It registers the watcher through the bridge's Board route and checks Board lists it for the bridge principal (your account needs `manage` in the channel to list registrations), waits for the reviewer to complete the bridge's task for the PR's current head, then for a `published` publication record by `<bridge principal>+github-publisher`. It checks the task stayed completed with its result and has the `publication=published` label, that GitHub has that review as a COMMENT on the reviewed commit, that exactly one review on the PR carries the publication's marker, that the body states verdict, confidence, explanation and spec coverage, that inline comments sit only on the report's locations while every finding appears, and that no credential leaks. Last, it makes a forged completion as you (not the bridge) with a copy of the report and sends a forged `POST /api/board/wake`, and checks neither publishes or records anything. The forged task stays completed on Board as evidence. The token file is never printed or written to evidence.

Scheduled publication recovery is also pending until the operator runs it. To prove the scheduler alone delivers a missed completion:

1. Set `BOARD_PUBLICATION_WATCHER=paused` on the bridge's production environment and redeploy. The Board function then registers no watcher, so no wake-up reaches the bridge.
2. Open a fresh PR in the controlled repository and let the reviewer complete its task.
3. Run the check right away:

   ```sh
   pnpm factory publication-verify <the options above> --recovery \
     --cron-secret-file <private copy of CRON_SECRET> [--schedule-wait 660]
   ```

   It re-registers the (now empty) watcher set and checks the publisher watcher is gone, that the deployment registered the publication recovery cron (`vercel crons list --json` in the linked `apps/github`), and that the recovery route refuses runs without or with a wrong `CRON_SECRET`. It then waits up to `--schedule-wait` seconds (default 11 minutes, two scheduled runs) for a `published` record whose delivery was started by a `scheduled` run. It runs the normal publication checks and, last, an operator recovery run for the task, which must answer `already-published` with still one marked review and the task completed at the same epoch. The cron secret is never printed or written to evidence.

4. Remove `BOARD_PUBLICATION_WATCHER`, redeploy and register the watcher again (`curl -X POST https://<production domain>/api/board/watchers`).

A GitHub outage, a timed-out write or a crash between the GitHub review and its Board publication record cannot be caused on demand on the hosted services; they are proven only by the deterministic fault tests ([status](docs/architecture.md#publication-acceptance-status)).

### Deployed review journey

Pending until the operator runs it: no complete deployed journey has been observed yet (status and what to record: [evidence](docs/evidence/github-review-publication/README.md)). `pnpm factory journey-verify` proves the whole path once on real services: a signed GitHub PR event, a trusted Board review task, a claimed real Eve review through the proxy, an accepted report on the completed task, the hosted watcher, and a GitHub COMMENT review with its Board publication record. It composes `bridge-verify` and `publication-verify` and does not repeat their checks.

Prerequisites, all set up as described above:

1. The bridge deployed with every production variable, including `BOARD_REVIEWER_ACTOR` and `REVIEWER_ACCESS_KEY`, its watcher registered, its cron jobs enabled.
2. The reviewer pointed at the deployed bridge and the bridge's production principal: `pnpm factory board-setup --channel <channel> --producer vercel:project:<project id>:production …` and `pnpm factory bridge-access --url https://<production domain>`. After `board-verify`, restore these: `journey-verify` checks the reviewer's `.env` and stops with a blocker if they point elsewhere.
3. A controlled repository, enabled in `GITHUB_ALLOWED_REPOSITORIES`, with the App installed, a repository rule file (`AGENTS.md` or a coding standard) and these seeded open, non-draft PRs, opened while the reviewer is stopped:
   - `--general-pr`: a change with a defect against the repository's own rules and no linked specification. Expected: a disclosed general review (spec `unavailable`), no requirement invented.
   - `--spec-pr`: a change that closes an issue in the same repository stating its requirements, with one seeded Standards defect and one seeded Spec miss. Expected: verdict FAIL with a blocking Standards finding citing the rule and a blocking Spec finding quoting the requirement.
   - `--incomplete-pr`: a change whose changed code the reviewer cannot read (for example a changed source file with NUL bytes, which git reads as binary). Expected: an INCOMPLETE report published as not a full review, or a failed task with INCOMPLETE evidence and nothing published. Never PASS.
   - optional: a fork PR (`--fork-pr`) and, for `--manual`, a `@reviewer review` comment from an account with write access on the general PR.
4. Recorded passing runs of the commands the journey cannot repeat in one run (each needs a paused watcher, an inactive webhook, stand-in reviewer processes or restarts): `verify --review`, `verify --restart --provider-failure --retention`, `board-verify`, `bridge-verify --missed-pr` and `publication-verify --recovery`, each with `--evidence` at the path the journey reads (listed in its blockers when absent).

Run it with the reviewer stopped. It starts the reviewer itself once intake is proven:

```sh
pnpm factory down
pnpm factory journey-verify \
  --url https://<production domain> --repo <owner>/<name> \
  --webhook-secret-file <private copy of the webhook secret> \
  --producer vercel:project:<project id>:production \
  --reviewer-actor <BOARD_REVIEWER_ACTOR> --team <team slug> [--board-name <name>] [--channel review] \
  --general-pr <N> --spec-pr <N> --incomplete-pr <N> \
  --disallowed-repo <owner>/<other> --fork-pr <N> --manual --read-only-caller <login with read access> \
  --repository-access [--github-token-file <read-only token for a private repository>] \
  [--intake-wait 120] [--wait 1800] [--denied-wait 60] \
  --evidence docs/evidence/github-review-publication/journey
```

In order, it:

1. Lists blockers: a bridge URL that is not https, reviewer settings (`BOARD_REVIEW_CHANNEL`, `BOARD_TRUSTED_PRODUCER`, `BOARD_TEAM`, `BOARD_NAME`, `GITHUB_BRIDGE_URL`) that do not match this journey, options left out, companion runs without passing evidence, and checks nothing can prove on demand yet (headless provider credential refresh). It checks that Compose defines only the proxy and the reviewer. A configuration blocker stops the run here.
2. Runs `bridge-verify` on the general PR with the reviewer stopped: signed intake, unsigned and tampered deliveries refused, replays deduplicated, disallowed repository and read-only requester refused, the fork PR, repository access.
3. Registers the publication watcher, then starts the reviewer (`pnpm factory up`) and records its model.
4. For each seeded PR, waits until its review tasks settle, then runs `publication-verify` (the forged completion and wake-up only once) and judges the accepted report: confidence 1–5 with its rationale, bound to the reviewed commit; the reviewer's static inspection stated apart from CI evidence; the trace from task to attempt, local Eve sessions, report digest and GitHub review; the PR's expectation above; and one published review per completed task (an authorized re-review is its own review).

It writes `journey-acceptance.json` (and the composed commands' own evidence under `intake/` and `publication-pr-<N>/`): the run kind, the model and settings used, every check, the blockers, the trace, and the behaviors proven only by deterministic fault injection, listed apart. It prints `Journey: PASS` and exits 0 only when every check passed and nothing is blocked; `BLOCKED` means the checks it could run passed but something is unproven. Secrets are never printed or written. The reviewer's tasks, reports and the GitHub reviews stay as evidence.

`infra/src/journey-acceptance.test.ts` rehearses the command against the built bridge functions, the GitHub double, a local Board and the reviewer's real Board worker with a stand-in analysis; its evidence says `rehearsal`, and a rehearsal is always blocked from passing.

## Contributing

Read [AGENTS.md](AGENTS.md) and [coding standards](CODING_STANDARDS.md). `pnpm validate` runs format/lint, typecheck, tests and build, as CI does.
