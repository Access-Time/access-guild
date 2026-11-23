# Architecture

Status: factory foundation, GitHub review intake (signed PR events and scheduled reconciliation become Board review tasks) and Board task execution (the reviewer claims review tasks, accepts a validated report on Board and completes them; review analysis is still a placeholder). Agreed design is summarized here; the glossary defines terms.

```text
                 Vercel (public HTTPS)                    Docker host (private)
GitHub ──webhook──▶ apps/github bridge ──▶ Board ◀──outbound── reviewer (Eve) ──▶ proxy ──▶ provider
   ▲                (separate deployment)  (tasks)             127.0.0.1:3002     internal   (GPT Sol)
   └─ open PRs read by bridge reconciliation ◀── Vercel cron (every 5 min) or operator
```

## Deployment boundaries

- **Self-hosted runtime (root `compose.yaml`)**: upstream CLIProxyAPI and the reviewer Eve agent. Started with `pnpm factory up` after credential bootstrap; plain `docker compose up` would skip the factory's env-override and ownership checks. No inbound public endpoint, tunnel or worker callback: agents reach Board and GitHub outbound only.
- **GitHub bridge (`apps/github`, Vercel)**: deployed independently from this monorepo as its own Vercel project. It verifies signed GitHub webhooks and admits review tasks to Board, and reconciles enabled repositories' open PRs on a schedule to recover missed deliveries (see [GitHub bridge](#github-bridge)); publishing accepted results arrives with the publication slice. It is not in Compose and never needs network access to Docker services.
- **Board (Vercel)**: authoritative task, claim and result store. Not self-hosted.

## Self-hosted runtime

| Service    | Image                                             | Reachability                                                 | State                                                                                                                              |
| ---------- | ------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `proxy`    | `eceasy/cli-proxy-api:v8.1.1` (digest pinned)     | project network only, no published port                      | provider OAuth in the external volume named by `PROXY_AUTH_VOLUME`; config from `.state/proxy/config.yaml`                         |
| `reviewer` | built from `agents/reviewer` (Node 24, Eve 1.3.0) | `127.0.0.1:${REVIEWER_PORT}`; outbound to Vercel's Board API | Eve sessions in volume `reviewer-data`; diagnostic evidence in volume `reviewer-evidence`; secrets mounted from `.state/reviewer/` |

The reviewer runs as `node` (built with the operator's uid/gid on Linux hosts so the 0400 bind-mounted secrets are readable; uid 1000 under Docker Desktop; never uid or gid 0, which the build, bootstrap and every factory command refuse and `verify` checks numerically on the running process), read-only root filesystem, all capabilities dropped, `no-new-privileges`, memory/CPU/PID limits, no Docker socket and no home mounts. The proxy is upstream and runs as its image's root user, with capabilities dropped and no published ports. `bootstrap` and `up` check read-only that existing reviewer volumes are owned by the configured uid (Docker copies image ownership only into a new volume) and stop with an explicit, data-preserving fix rather than changing them. Compose prefers exported shell variables over `.env`, so factory commands refuse any exported value that disagrees with a setting in `.env`.

### Model route

`agents/reviewer/src/proxy-model.ts` creates an explicit AI SDK OpenAI-compatible provider named `local-proxy` pointing at `http://proxy:8317/v1`. The scoped proxy client key is read from a mounted secret per request. Eve reports the model as `local-proxy/<model>`. Eve compiles the model identity at build time, so `REVIEWER_MODEL` is a build argument, recorded as the image label `io.access-guild.reviewer.model`; `pnpm factory status|up|verify` report the running container's label, not `.env`. There is no fallback model.

### Operator access

`agents/reviewer/src/bearer-auth.ts` admits Eve channel requests only with the operator bearer key (constant-time comparison, reread per request). Missing or malformed keys get 401; a missing, unreadable or empty key file is a loud configuration error (`src/credentials.ts`, shared with the proxy client key).

### Credentials

`pnpm factory bootstrap` writes `.state/` (0700 directories, 0400 files) and a non-secret `.env`. The proxy auth volume is declared external, so Compose never creates or deletes it; migration reuses the prototype's authenticated volume in place. Provider login (`pnpm factory login codex`) is an explicit interactive step.

## Persistence and diagnostics

Eve session/workflow storage lives in the `reviewer-data` volume (Eve local World, `retention: "default"`) and survives container restart and replacement. The factory does not prune it.

Local diagnostic evidence lives in a separate `reviewer-evidence` volume. `agents/reviewer/agent/instrumentation/diagnostics.ts` subscribes to Eve lifecycle events and records them through `src/evidence-store.ts`: one append-only NDJSON file per session, with the attempt reference (session title set by the Eve channel from `clientContext.attempt`), model runs, replies, tool calls and failures classified as auth/config/inference/tool/persistence. The store redacts runtime secret values on every write and bounds oversized values.

Retention (`DIAGNOSTIC_RETENTION_DAYS`, default 30, set by bootstrap) runs in the reviewer at startup and hourly, and on demand through `pnpm factory prune`. It removes sessions whose last activity is older than the period, including abandoned ones whose turn never settled, and touches nothing but session evidence files. Board and provider retention are separate policies. Operators read evidence through `pnpm factory sessions|inspect|prune`, which run `src/evidence-cli.ts` in a one-off container from the reviewer image with only the evidence volume mounted (read-only except for prune; no network, resource limits), so evidence stays readable when the reviewer is down. A review attempt maps to every session titled with it.

## Board task execution

The reviewer claims its own review tasks from Board; there is no runner, coordinator or task database. The deterministic lifecycle (`agents/reviewer/src/review-worker.ts`) runs inside the Eve server process, started by `agent/instrumentation/board-worker.ts` (Eve's only hook that runs once at server startup and at shutdown) through `src/board-runtime.ts`. The model does review judgment only; claims, leases, validation and settlement are code.

**Waking up.** Once Eve answers ready and Board confirms the credential (`me()`), the worker follows Board's outbound event feed for the review channel (`board.task=ready`), and lists ready tasks at startup and every minute, so a lost event or downtime loses no work. Board does not start a stopped container; ready tasks wait for it. Neither path calls a model: idle waiting is pure Board long-polling.

**Trust.** Every task, whether discovered or named by an event (a direct reference), is checked before claiming and again on the claim's answer: it is a thread root in `BOARD_REVIEW_CHANNEL`, written on Board (not imported by sync), labelled `kind=review`, and its owner principal or its actor equals `BOARD_TRUSTED_PRODUCER`. Production trusts the bridge's principal `vercel:project:<id>:production`; an actor ID (`<principal>+<profile>`) narrows trust to one profile, which is attribution, not a separate credential. Handles, display names and labels never grant trust. Anything else is logged as denied once and never claimed. Board's own `claim --ready` is not used: it also takes the claimer's own principal's tasks. A trusted task whose review request does not validate is claimed and failed without reasoning.

**One attempt.** The worker works one task at a time; later work stays ready. It claims by ID, asking for a five-minute lease and keeping what Board grants (`until`; Vercel caps it at five minutes), renews a third of the way through each granted lease, and treats `claim_lost` or a lease that ran out while renewals failed as loss. The attempt (`review-<task>-e<claim epoch>`) is recorded as a task reply (`review-attempt` block: task, request, repository, PR, head and base, epoch, lease) before analysis starts. Analysis receives the validated request and an abort signal; each attempt starts fresh Eve sessions tagged with the attempt id, so sessions and local evidence trace back to it.

**Acceptance.** The runtime binds analysis output to the task, attempt, request and snapshot and validates it against the report contract (`packages/contracts`, `access-guild.review-report/v1`). It renews the claim once more right before storing anything, uploads the full report as `review-report.json` on a reply with a readable summary, then completes the task with a `access-guild.review-result/v1` result naming that reply, its attachment and the SHA-256 of the report bytes. Completion under a valid claim is what accepts a report; a stored reply without it is inert. A code verdict of FAIL, or a general review without a spec, completes normally. Analysis that throws, or returns a report the contract rejects, fails the task with the reason. On claim loss (supersession cancels the task, a takeover, expiry) the attempt is aborted and nothing is stored or completed; Board's fencing refuses the stale owner's writes too. On shutdown the held claim is released. Completion does not wait for GitHub publication.

**Analysis seam.** `ReviewAnalysis` in `review-worker.ts` is the boundary review analysis plugs into. Until the general review is built, `src/placeholder-analysis.ts` runs one real Eve turn per attempt (proving a fresh session runs only after the claim) and returns an honest `INCOMPLETE` report with confidence 1, no findings and the limitation that no code was inspected.

**Credential.** The reviewer reads its Board credential from the mounted secret `reviewer_board_token` at each request (`src/board-access.ts`) and sends it to Vercel's API; nothing else carries it, and local evidence redacts it. Vercel's board accepts a Vercel token for the team, so the principal is the token's account (`vercel:user:<id>`) and the reviewer writes as its `reviewer` profile. A person's token can do everything on the team board, so use a dedicated account's token where possible; `pnpm factory board-setup --vercel-login` copies the operator's own CLI login and is meant for acceptance. Board settings (`BOARD_TEAM`, `BOARD_NAME`, `BOARD_REVIEW_CHANNEL`, `BOARD_TRUSTED_PRODUCER`) are non-secret `.env` values; without a review channel the worker stays off, and a partial configuration or missing credential stops startup.

Not yet covered (later slices): the 20-minute job deadline and transient retries, human-input blocking, resuming or reconciling interrupted attempts and stored-but-unaccepted reports, cursor replay of the event feed, and the real review analysis.

### Board acceptance status

Automated tests run the worker against Board's local backend over real HTTP, with the reviewer, the trusted producer and another producer as distinct principals: claim before reasoning, report and completion, FAIL and no-spec completion, failed analysis and invalid reports, one task at a time, event-feed wake-up with no idle reasoning, untrusted producer, the bridge's profile name on another principal, wrong channel by direct reference, claim loss during analysis and just before acceptance, and release on shutdown. They do not prove hosted behavior.

`pnpm factory board-verify` ran against the team's hosted board ([evidence](evidence/eve-board-task-execution/acceptance.json)) with the reviewer in Docker authenticated by a copied Vercel login: zero model sessions over 70 s idle with only untrusted work; tasks by another actor of the same principal, by the misleading `github-bridge` profile and in another channel left unclaimed; a trusted task claimed with a granted lease of at most five minutes, recorded, reviewed in one fresh Eve session with real inference after the claim, renewed before storage, completed with a contract-valid, digest-matching report; and a task canceled during its attempt answering the stale owner's renewal with `claim_lost`, with nothing stored or completed. Still pending:

- the trusted producer being the deployed bridge's project principal (no bridge deployment yet), so cross-principal denial is proven only on the local backend; the hosted run's producers were profiles of one principal;
- mid-attempt renewal on the hosted board (the placeholder finishes well inside a third of the lease), takeover after lease expiry and racing workers;
- a dedicated reviewer account or narrower credential instead of a person's login;
- the real general review producing the report ("real Eve report" acceptance lands with the review analysis).

## GitHub bridge

`apps/github` is two Vercel Node.js functions: `POST /api/github/webhook` (`src/webhook.ts`), the GitHub App's webhook URL, and [reconciliation](#reconciliation) at `/api/github/reconcile`. Both admit through one path (`src/admission.ts`). Per delivery, within an 8 s budget below GitHub's 10 s deadline:

1. Reads the body as bytes and checks `X-Hub-Signature-256` (HMAC-SHA256 of those exact bytes, constant-time) before parsing anything. Missing, malformed or mismatched signatures answer 401.
2. Handles `pull_request` `opened`, `reopened`, `ready_for_review` and `synchronize` (new commits) alike, each only prompting a read of current PR state, and `issue_comment` `created` carrying a [manual review command](#manual-re-review). Ping answers 200; other events, such as published reviews and review comments, and other actions, including `edited` and `converted_to_draft`, are ignored with 200. Missed deliveries are recovered by [reconciliation](#reconciliation).
3. Requires the repository in `GITHUB_ALLOWED_REPOSITORIES` (403 otherwise, before any GitHub call), then mints an installation token scoped to that one repository id with `pull_requests: read` (plus `metadata: read` for a manual command); GitHub refusing it (not selected, uninstalled) answers 403. Fork PRs need no access to the contributor fork: the PR is read through the base repository and checked out later via `refs/pull/<n>/head`.
4. Reads current PR state rather than trusting the delivery: closed PRs are ignored and drafts deferred (200, no task); the head SHA pinned is the one GitHub reports now.
5. Creates a Board review task in `BOARD_REVIEW_CHANNEL` with labels `kind=review`, `repository`, `pr`, `head`, `trigger` (`automatic` or `manual`), kept off sync (`noSync`). Its text is a one-line summary plus the review request (`packages/contracts`) in a fenced `review-request` block. No PR title, body or credential is copied into it.
6. Supersedes the PR's review tasks for other heads (see [Supersession](#supersession)), whatever the trigger, also when the PR is a draft.
7. Answers 202 with the task id only after Board confirmed creation and recorded supersession. Board failing or not answering within the budget answers 503, so GitHub records a failed delivery; there is no local queue. GitHub does not redeliver on its own: the next [reconciliation](#reconciliation) run (or an operator redelivery) retries, and every step is idempotent.

### Review request and idempotency

The request (`access-guild.review-request/v1`) holds `requestId`, `trigger`, `source` (event, action, delivery id, installation id, received time), `repository` (id, full name, URL), `pullRequest` (number, URL, head SHA/ref/repository, base SHA/ref, `fromFork`, `checkoutRef`) and `requirements` (issues the PR closes by GitHub's keywords and links it labels as specifications; at most 10, never fetched here). Reviewers validate it with `parseReviewTaskText`.

`requestId` is the Board idempotency key. It is semantic, not per delivery, so redeliveries and an unacknowledged creation retried later return the existing task.

- Automatic: `github:<repository id>:pr:<number>:head:<sha>:automatic`. Every admitting event for the same head (concurrent ones included) reuses it; `source` records the delivery that created the task. A base-branch change (`edited`) at an unchanged head keeps the same identity, so it creates no new automatic work; a manual re-review covers it.
- Manual: `github:<repository id>:pr:<number>:manual:<comment id>`, one per command comment. A new command is a new request with a fresh task, even at an unchanged head, and automatic deduplication never suppresses it because the keys differ. A replayed or redelivered command returns its task as it is, even after the head moved: the task stays pinned to the head current when the command was admitted, and once a later head superseded it the replay finds it canceled (200 `ignored`) and never revives it. Reviewing the new head takes a new command.

`trigger` is `{ kind: "automatic" }` or `{ kind: "manual", commentId, commentUrl, requestedBy: { login, id }, authorization }`, where `authorization` is `{ kind: "repository-permission", role }` (the role GitHub reported, e.g. `write`, `maintain`, `admin` or a custom role based on them) or `{ kind: "automation-allowlist" }`. The comment's text is never copied into the request. `source.event` is `pull_request` or `issue_comment`.

### Manual re-review

A maintainer requests a fresh review, for example after a specification or repository rules changed without a new commit, by commenting on the PR conversation. The command grammar: a line of a newly created comment that starts with `@reviewer review` (case-insensitive), optionally followed by a note on that line or others. A mention inside a sentence, a quoted reply (`> @reviewer review`), a line in fenced code and `@reviewer reviewed` are not commands. Edited and deleted comments never request a review (post a new comment instead), nor do comments on plain issues, published reviews or review comments (those are separate events the bridge ignores).

Authority never comes from text in the delivery. After the signature and repository checks, the bridge asks GitHub for the comment author's role with `GET /repos/{owner}/{repo}/collaborators/{login}/permission` (installation token, Metadata read). The legacy base `permission` must be `write` or `admin`; `maintain` maps to write and custom roles to their base, so `triage`, `read`, `none` and unknown accounts (404) are refused with 403 and no task. An account in `GITHUB_REVIEW_AUTOMATION_ALLOWLIST` (logins, set only in the bridge's Vercel environment) is authorized without a role lookup; allowlist App bot accounts (`<app slug>[bot]`), which ordinary accounts cannot register. The author checked is the comment's author as GitHub signed it into the delivery, never a login named in the comment or the PR's author. GitHub failing or rate-limiting the lookup answers 503 for retry.

Loop prevention: a comment posted through the bridge's own App (`performed_via_github_app` matching `GITHUB_APP_ID` by App ID or client ID) is ignored before any GitHub call, even if its bot login is allowlisted, so later bridge status comments or published reviews quoting the command cannot trigger reviews. Reviewer agents in Docker hold no GitHub credentials and cannot comment. Other factory agents are not excluded for being bots: an allowlisted automation account's command is admitted.

The manual task reads current PR state like any admission: closed PRs are ignored and drafts deferred, the head pinned is GitHub's current one and requirement references come from the current PR description. Changed specifications and target-branch rules are therefore reconsidered by the fresh attempt without a code change. References stay references: the command grants no access to sources the reviewer could not already read. A manual task is review work pinned to its head, so the admission runs the same [supersession](#supersession) pass as an automatic one, and a later head supersedes it like any review task.

### Supersession

A new head makes the PR's review tasks for other heads obsolete. After admitting (or deferring a draft), the delivery lists the bridge producer's own review tasks for the PR, automatic and manual alike (labels `kind`, `repository`, `pr`; other producers' tasks are never touched), then reads the PR from GitHub again, and supersedes every listed task whose `head` differs from that head:

- an unfinished task (ready, claimed, blocked, failed) is canceled with reason `superseded by head <sha>`, which ends any claim; a completed task keeps its state and result;
- each gets the label `superseded-by=<sha>` (`SUPERSEDED_BY_LABEL` in `packages/contracts`). Threads, replies, reports and results are never edited or deleted.

Reading the head only after listing is what makes late and reordered deliveries safe: a task is superseded only for a head that was no longer current after the task existed, so a delivery that read an older head can never supersede newer work. If the head moved during the delivery itself, the task it just admitted is superseded by the same rule and it answers 200 `superseded`; the newer head's own delivery admits that head. A delivery for an older head that arrives late reads the current head, so it converges on the current task, and the idempotency key returns an obsolete task as it is (canceled), never revived. A head that returns after it was superseded (force-pushed back) therefore keeps its canceled task: the delivery answers 200 `ignored` and a manual re-review requests a fresh review of it.

What owners of obsolete work see: a reviewer holding a canceled task gets `claim_lost` on its next renew or completion, and reads the task's `canceled` state, reason and `superseded-by` label. Cancellation does not stop reasoning already running; the reviewer's lease handling stops it. A completed review of an obsolete head carries `superseded-by`; publication must not deliver it as current, and still compares the reviewed head with GitHub's current head before writing, because the label can lag a push and lease fencing does not make GitHub writes exactly-once.

The listing reads at most 500 of the PR's review tasks (10 pages of 50, oldest first). A PR with more fails the delivery with 503 `failed`, reason `more than 500 review tasks on Board for the PR; …`, rather than supersede from a partial list; the task it admitted is named in the response.

Supersession relies on a delivery or reconciliation for each new head. Board lists can trail writes briefly on Vercel; the delivery also considers the task it just created, and a later delivery or reconciliation completes anything a trailing list missed.

### Reconciliation

Webhook delivery is best effort: GitHub does not retry failed deliveries, the App's webhook can be inactive and the bridge can be redeploying or failing. Reconciliation (`src/reconcile.ts`) recovers the review work missed deliveries would have admitted, from GitHub and Board state alone.

**Invocation.** `GET` or `POST /api/github/reconcile` with `Authorization: Bearer <CRON_SECRET>`, compared in constant time; anything else answers 401 before any GitHub or Board call, and an unset or shorter-than-16-character `CRON_SECRET` answers 500 naming the setting. Two callers present it:

- **Schedule**: the build registers a Vercel Cron Job `{ path: "/api/github/reconcile", schedule: "*/5 * * * *" }` in the Build Output API `config.json`. Route, schedule and interval have one source, `apps/github/src/reconcile-schedule.ts` (exported as `@access-guild/github/reconcile-schedule`), shared by the build, the scan window's rotation and `bridge-verify`'s check of the deployed cron. Vercel invokes cron jobs only on the production deployment, with `GET` and the deployment's own `CRON_SECRET`, within the scheduled minute on Pro and Enterprise. Hobby limits cron jobs to once a day and fails the deployment, so five-minute reconciliation needs a Pro or Enterprise team. Vercel does not retry a failed invocation and may occasionally skip or repeat one; the next run covers either. Cron Jobs are Vercel's legacy scheduler, to be migrated to Schedules (public beta; a `path` schedule with `requestMethod: "GET"` calls this route the same way, also with `CRON_SECRET`, but the Build Output API documents only `crons`).
- **Operator**: `pnpm factory bridge-reconcile` when enabling or recovering the bridge, and `pnpm factory bridge-verify --missed-pr` in acceptance. Runs carrying `x-vercel-cron-schedule` are recorded as `scheduled`, others as `operator`.

**Scan.** For each repository in `GITHUB_ALLOWED_REPOSITORIES` only (other repositories are never listed):

1. `GET /repos/{owner}/{repo}/installation` with the App JWT finds the installation that reaches it; GitHub's 404 (not installed, uninstalled, repository no longer selected) records the repository as `rejected`.
2. An installation token scoped to that repository (`pull_requests: read`) lists its open PRs, 100 per page, at most 10 pages (more is reported `truncated`).
3. For each open PR in the run's window, the bridge producer's own review tasks for the PR are read from Board. The PR is `current`, with no write, when no task needs supersession for the listed head and either the head's automatic task exists (in any state: ready, claimed, completed, canceled) or the PR is a draft. A PR with more than 500 review tasks is recorded `failed` with the same reason as a delivery, never judged from a partial list.
4. Otherwise the PR goes through [admission](#github-bridge) exactly as a delivery: the same repository policy, a repository-id-scoped installation token, a fresh read of current PR state (the listing's head only decides whether to look), the semantic automatic key `github:<repository id>:pr:<number>:head:<sha>:automatic` and supersession. The review request's `source` is `{ kind: "github-reconciliation", run, runId, installationId, receivedAt }`.

Because the key and supersession are shared, reconciliation never duplicates same-head automatic work a delivery admitted (or the reverse), never revives a canceled task for a head that returned, and supersedes older heads' tasks a missed `synchronize` left open. Manual tasks are keyed by their command comment, so manual history neither suppresses automatic recovery nor blocks a later `@reviewer review`. Reconciliation creates only automatic work: a command comment whose delivery was missed is not recovered (comment again). Closed PRs are not listed.

**Bounds and resumption.** A run considers at most 100 PRs, stops starting work after 40 s (the function's `maxDuration` is 60 s) and gives each admission the webhook's 8 s deadline. PRs are ordered by repository and number; a scheduled run's window starts at `floor(now / 5 min) × 100` modulo their count and wraps, so consecutive runs cover every PR whatever happened before. An operator run passes `?from=<index>` and walks to the end of the list; `bridge-reconcile` follows the reported `next` until it wraps. No cursor, lock or progress is kept in function memory or disk: Board tasks are the progress, and concurrent or repeated runs converge on the same idempotency keys.

**Outcomes.** The response, and one structured log line per repository and PR (`event: reconciliation.repository` / `reconciliation.pull_request` with the `runId`) in the deployment's runtime logs, record each outcome: repositories `listed`, `truncated`, `rejected` or `failed`; PRs `current`, `admitted`, `superseded`, `ignored`, `rejected` or `failed` with a reason (and Board's error code). A failure for one repository or PR (GitHub outage or rate limit, Board outage, an unknown acknowledgement, a deadline) never stops the scan. The run answers 200 `reconciled`, or 503 `failed` when anything failed or was left unreached, which the Cron Jobs tab's logs show; the next run retries from the same comparison. An unacknowledged creation is found again by its key (`current` next run). Installation tokens are minted per run, so their one-hour expiry cannot outlive one.

### Identity and credentials

On Vercel the bridge's Board handle uses the deployment's OIDC token, so no Board credential is stored. Tasks are owned by the bridge project's production principal `vercel:project:<project id>:production` and written by its profile `github-bridge` (`<principal>+github-bridge`). The principal is what reviewers trust (`claim --from <principal>`); profiles are attribution only, so the bridge project must contain nothing but the bridge. Board's default grant g2 lets every project on the team, previews included, post and label everywhere, so a display name or channel alone never proves the producer.

The App private key and webhook secret exist only as sensitive environment variables of the bridge's Vercel project, read per request; errors name the setting, never its value. Board payloads and logs carry no credentials.

### Deployment shape

`pnpm --filter @access-guild/github build` bundles each function with esbuild into a Build Output API v3 tree (`apps/github/.vercel/output`, gitignored) with request helpers off, so Vercel hands the webhook the raw body: `functions/api/github/webhook.func` (`maxDuration` 15 s) and `functions/api/github/reconcile.func` (60 s), plus the reconciliation cron in `config.json`. Vercel's static build detects that tree after the build command. Settings: [README](../README.md#deploy-the-github-bridge).

### Hosted acceptance status

Not yet run. Automated tests cover the webhook and reconciliation routes at their HTTP boundary against a GitHub API double and Board's local backend (including Board outage, lost acknowledgement and no answer; repeated, concurrent and reordered deliveries; a push landing mid-delivery; supersession of ready, claimed and completed tasks; missed opening, readiness and head updates recovered by reconciliation; GitHub and Board failures mid-scan; revoked installations; unauthenticated runs; paging and bounded runs over 130 PRs), and rehearse the built functions over HTTP with a local Board that authenticates the bridge as a project principal. They do not prove hosted behavior. Pending, needing the operator's GitHub App, Vercel project and team Board (see [README](../README.md#hosted-acceptance)):

- a real GitHub delivery reaching the production domain through Deployment Protection, and an unsigned/tampered one refused by the bridge itself;
- Vercel detecting the Build Output API tree from the build command, Node.js 24 runtime, and the deployment's OIDC token authenticating the Board handle inside a Build Output API function;
- the task's owner on the hosted Board being exactly the bridge's production principal, with the narrowed grants, and the task claimable with `from` that principal;
- installation-token scoping on the real App (selected repositories, `pull_requests: read`), including a fork PR and a draft PR;
- a real `@reviewer review` comment delivered as `issue_comment` (Issues read permission), the collaborator-permission lookup with a `metadata: read` installation token, and a read-only caller refused (`bridge-verify --manual`);
- admission completing within GitHub's 10 s deadline while the Docker reviewer is stopped: `bridge-verify` times its own signed deliveries that admit or find a task and fails at 10 s or more; GitHub's own deliveries are checked by hand in the App's Recent Deliveries;
- a real push's `synchronize` delivery superseding the older head's automatic and manual tasks: the bridge's own grant canceling and labelling its tasks, and hosted list lag after a push;
- concurrent same-id task creation converging on one task on the hosted Board (verified only on the local backend);
- the reconciliation cron registered from the Build Output API `crons` on the team's plan (Pro or Enterprise), firing every five minutes with the deployment's `CRON_SECRET` through Deployment Protection, and recovering a PR opened while the App's webhook was inactive (`bridge-verify --missed-pr`); `vercel crons list --json` output shape, which the check reads loosely;
- the real `GET /repos/{owner}/{repo}/installation` answer for an uninstalled App or unselected repository, and name-scoped (`repositories`) installation tokens for listing.

## Not yet present

The GitHub integration package (`packages/github`) arrives when publication gives the platform code a second consumer. Future agent roles and integrations are added as sibling packages when needed.
