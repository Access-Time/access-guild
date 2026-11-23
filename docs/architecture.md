# Architecture

Status: factory foundation plus GitHub review intake (signed PR openings become Board review tasks). Agreed design is summarized here; the glossary defines terms.

```text
                 Vercel (public HTTPS)                    Docker host (private)
GitHub ──webhook──▶ apps/github bridge ──▶ Board ◀──outbound── reviewer (Eve) ──▶ proxy ──▶ provider
                    (separate deployment)  (tasks)             127.0.0.1:3002     internal   (GPT Sol)
```

## Deployment boundaries

- **Self-hosted runtime (root `compose.yaml`)**: upstream CLIProxyAPI and the reviewer Eve agent. Started with `pnpm factory up` after credential bootstrap; plain `docker compose up` would skip the factory's env-override and ownership checks. No inbound public endpoint, tunnel or worker callback: agents reach Board and GitHub outbound only.
- **GitHub bridge (`apps/github`, Vercel)**: deployed independently from this monorepo as its own Vercel project. It verifies signed GitHub webhooks and admits review tasks to Board (see [GitHub bridge](#github-bridge)); publishing accepted results arrives with the publication slice. It is not in Compose and never needs network access to Docker services.
- **Board (Vercel)**: authoritative task, claim and result store. Not self-hosted.

## Self-hosted runtime

| Service    | Image                                             | Reachability                            | State                                                                                                                              |
| ---------- | ------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `proxy`    | `eceasy/cli-proxy-api:v8.1.1` (digest pinned)     | project network only, no published port | provider OAuth in the external volume named by `PROXY_AUTH_VOLUME`; config from `.state/proxy/config.yaml`                         |
| `reviewer` | built from `agents/reviewer` (Node 24, Eve 1.3.0) | `127.0.0.1:${REVIEWER_PORT}`            | Eve sessions in volume `reviewer-data`; diagnostic evidence in volume `reviewer-evidence`; secrets mounted from `.state/reviewer/` |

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

## GitHub bridge

`apps/github` is one Vercel Node.js function at `POST /api/github/webhook` (`src/webhook.ts`), the GitHub App's webhook URL. Per delivery, within an 8 s budget below GitHub's 10 s deadline:

1. Reads the body as bytes and checks `X-Hub-Signature-256` (HMAC-SHA256 of those exact bytes, constant-time) before parsing anything. Missing, malformed or mismatched signatures answer 401.
2. Handles `pull_request` `opened`, `reopened`, `ready_for_review` and `synchronize` (new commits) alike, each only prompting a read of current PR state, and `issue_comment` `created` carrying a [manual review command](#manual-re-review). Ping answers 200; other events, such as published reviews and review comments, and other actions, including `edited` and `converted_to_draft`, are ignored with 200. Scheduled reconciliation is a later intake slice.
3. Requires the repository in `GITHUB_ALLOWED_REPOSITORIES` (403 otherwise, before any GitHub call), then mints an installation token scoped to that one repository id with `pull_requests: read` (plus `metadata: read` for a manual command); GitHub refusing it (not selected, uninstalled) answers 403. Fork PRs need no access to the contributor fork: the PR is read through the base repository and checked out later via `refs/pull/<n>/head`.
4. Reads current PR state rather than trusting the delivery: closed PRs are ignored and drafts deferred (200, no task); the head SHA pinned is the one GitHub reports now.
5. Creates a Board review task in `BOARD_REVIEW_CHANNEL` with labels `kind=review`, `repository`, `pr`, `head`, `trigger` (`automatic` or `manual`), kept off sync (`noSync`). Its text is a one-line summary plus the review request (`packages/contracts`) in a fenced `review-request` block. No PR title, body or credential is copied into it.
6. Supersedes the PR's review tasks for other heads (see [Supersession](#supersession)), whatever the trigger, also when the PR is a draft.
7. Answers 202 with the task id only after Board confirmed creation and recorded supersession. Board failing or not answering within the budget answers 503, so GitHub records a failed delivery; there is no local queue. GitHub does not redeliver on its own: an operator redelivery (and later scheduled reconciliation) retries, and every step is idempotent.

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

Supersession relies on a delivery (or later reconciliation) for each new head. Board lists can trail writes briefly on Vercel; the delivery also considers the task it just created, and a later delivery or reconciliation completes anything a trailing list missed.

### Identity and credentials

On Vercel the bridge's Board handle uses the deployment's OIDC token, so no Board credential is stored. Tasks are owned by the bridge project's production principal `vercel:project:<project id>:production` and written by its profile `github-bridge` (`<principal>+github-bridge`). The principal is what reviewers trust (`claim --from <principal>`); profiles are attribution only, so the bridge project must contain nothing but the bridge. Board's default grant g2 lets every project on the team, previews included, post and label everywhere, so a display name or channel alone never proves the producer.

The App private key and webhook secret exist only as sensitive environment variables of the bridge's Vercel project, read per request; errors name the setting, never its value. Board payloads and logs carry no credentials.

### Deployment shape

`pnpm --filter @access-guild/github build` bundles the function with esbuild into a Build Output API v3 tree (`apps/github/.vercel/output`, gitignored) with request helpers off, so Vercel hands the function the raw body. Vercel's static build detects that tree after the build command. Settings: [README](../README.md#deploy-the-github-bridge).

### Hosted acceptance status

Not yet run. Automated tests cover the webhook route at its HTTP boundary against a GitHub API double and Board's local backend (including Board outage, lost acknowledgement and no answer; repeated, concurrent and reordered deliveries; a push landing mid-delivery; supersession of ready, claimed and completed tasks), and rehearse the built function over HTTP with a local Board that authenticates the bridge as a project principal. They do not prove hosted behavior. Pending, needing the operator's GitHub App, Vercel project and team Board (see [README](../README.md#hosted-acceptance)):

- a real GitHub delivery reaching the production domain through Deployment Protection, and an unsigned/tampered one refused by the bridge itself;
- Vercel detecting the Build Output API tree from the build command, Node.js 24 runtime, and the deployment's OIDC token authenticating the Board handle inside a Build Output API function;
- the task's owner on the hosted Board being exactly the bridge's production principal, with the narrowed grants, and the task claimable with `from` that principal;
- installation-token scoping on the real App (selected repositories, `pull_requests: read`), including a fork PR and a draft PR;
- a real `@reviewer review` comment delivered as `issue_comment` (Issues read permission), the collaborator-permission lookup with a `metadata: read` installation token, and a read-only caller refused (`bridge-verify --manual`);
- admission completing within GitHub's 10 s deadline while the Docker reviewer is stopped;
- a real push's `synchronize` delivery superseding the older head's automatic and manual tasks: the bridge's own grant canceling and labelling its tasks, and hosted list lag after a push;
- concurrent same-id task creation converging on one task on the hosted Board (verified only on the local backend).

## Not yet present

The GitHub integration package (`packages/github`) arrives when publication gives the platform code a second consumer. Future agent roles and integrations are added as sibling packages when needed.
