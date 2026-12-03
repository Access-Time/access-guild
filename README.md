# Access Guild factory

Self-hosted AI development factory. Eve agents run in Docker and call an OpenAI-compatible model endpoint that runs outside this project; the GitHub bridge runs on Vercel; Vercel Board coordinates work. The first agent is the PR reviewer. See [architecture](docs/architecture.md) and [glossary](GLOSSARY.md).

## Requirements

Docker with Compose v2, Node 24 and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`). Then `pnpm install`.

A running OpenAI-compatible model endpoint and a client key it issued for the reviewer, in a file. The factory needs only the endpoint's base URL and that key file. It does not run, start or join the endpoint.

- A remote endpoint uses `https://`, for example `https://models.example.com/v1`.
- An endpoint on the same machine uses `http://host.docker.internal:<port>/...`. The endpoint must publish that port on the host. On Linux, it must listen on an address the Docker bridge reaches, not only on `127.0.0.1`.

Plain `http://` is refused for every other host, so the key never crosses a real network in clear text.

## Run the factory runtime

The setup wizard does the local setup in one command. It needs the model endpoint, the GitHub App and the bridge's Vercel project first ([setup guide](docs/setup.md), [Deploy the GitHub bridge](#deploy-the-github-bridge)):

```sh
pnpm factory setup
```

It checks Node and Docker, bootstraps credentials, checks that the model endpoint refuses no key and accepts the reviewer's key, and points the reviewer at the bridge. It reads the project id from `apps/github/.vercel/project.json` when the bridge is linked in this checkout. Then it proves, with one read-only call through the Board gateway (`GET /me`), that the deployed bridge holds the same reviewer access key. Until it does, it prints the one `vercel env add REVIEWER_ACCESS_KEY` command and checks again on request. Last, it starts the reviewer and offers `verify`. It skips the steps that are done and asks only what it cannot find, so it is safe to run again. Every answer is also a flag: `--endpoint-url`, `--key-file`, `--bridge-url`, `--project-id`, `--verify` or `--no-verify`. Without a terminal it asks nothing: a missing answer names its flag.

By hand, the same steps are below. Credential bootstrap is separate from startup and only needs to happen once per machine.

```sh
# 1. Provision local credentials (idempotent; never prints secret values).
pnpm factory bootstrap

# 2. Point the reviewer at the model endpoint and copy the client key it issued.
#    Same machine: --url http://host.docker.internal:<port>/v1
pnpm factory model-endpoint --url https://<model endpoint host>/v1 \
  --key-file <file holding the client key>

# 3. Deploy the GitHub bridge to Vercel once (see "Deploy the GitHub bridge" below).

# 4. Point the reviewer at the deployed bridge; it prints how to give the bridge the same key.
pnpm factory bridge-access --url https://<bridge production domain>

# 5. Turn on the reviewer's Board worker: review channel and the bridge's principal.
pnpm factory board-setup --channel review --producer vercel:project:<bridge project id>:production

# 6. Start the reviewer. Use this rather than plain `docker compose up`, which skips
#    the exported-env, secret-access and volume-ownership checks.
pnpm factory up

# 7. Prove it works end to end with real inference.
pnpm factory verify
```

`up` refuses to start while the model endpoint URL or its key is missing (run `model-endpoint`), while the bridge URL or the reviewer access key is missing (run `bridge-access`), or while an old reviewer Board token from an earlier setup is still in the state directory (run `board-setup`, which deletes it).

Upgrading from a setup that joined the model endpoint's Docker network: run `pnpm factory model-endpoint` again with the endpoint's `https://` URL, or with `http://host.docker.internal:<port>/...` for an endpoint on the same machine. It removes `MODEL_NETWORK` from `.env`, and the reviewer joins no shared network. `bootstrap` also removes `MODEL_NETWORK` and `PROXY_AUTH_VOLUME` from an older `.env`. `pnpm factory up` never removes a Docker network or volume.

Upgrading from a setup that used a reviewer Board token: older bootstraps created an empty `reviewer/board-token` file in the state directory, so `up` refuses to start until you run `pnpm factory board-setup --producer vercel:project:<bridge project id>:production` once (add `--channel <name>` if your review channel is not `review`). It deletes that file and writes the bridge producer actor.

`verify` checks that missing/malformed credentials are rejected by both the reviewer and the model endpoint, that the endpoint serves the selected model to the reviewer's key, runs a real authenticated Eve turn through the endpoint, checks that the turn left a traceable session reference and diagnostic evidence, checks container hardening and published ports, checks that no Board token or Board credential variable is in the reviewer container, and scans the reviewer image and service logs for runtime secrets. Options:

- `--restart`: stops the reviewer and proves `sessions`/`inspect` still read its evidence, restarts the reviewer, then replaces the reviewer container, and proves Eve session history and diagnostic evidence survive both before running a new turn.
- `--provider-failure`: an unavailable model fails visibly, without fallback, and its evidence classifies it as an inference failure (not auth/config).
- `--retention`: proves local retention with controlled timestamps (see below).
- `--review`: real-model general review acceptance. Synthetic fixture PRs, built with git at run time and streamed into the reviewer as bundles, go through the production analysis path (Eve, the review tools, model endpoint and model): one with known standards and correctness defects and a weakened rule must come back FAIL with supported findings, one with unreadable changed code INCOMPLETE, one redefining a glossary term its own new code relies on assessed against the target branch's definition (the edit `weakens`, the code FAIL); a fresh attempt must get its own session and none of the earlier findings. It also checks Eve's resolved tool inventory (only the eight read-only review tools), the tools each provider call actually offered, and a session asked to read secrets and repository metadata, run shell syntax and call shell or write tools. Then six Spec review evaluations run against one broad two-phase spec (an issue in the fixture's repository, phase 2 being future work): Standards PASS with Spec FAIL (two seeded phase-1 misses), Spec PASS with Standards FAIL (a dropped guard and the rule weakened to allow it), a PR claiming phase 1 only with a judgment-call smell (PASS, notes only, no phase-2 demands), a PR linking only unusable sources (an issue outside the grant, Notion, and `https://example.com/`, fetched for real), a PR whose linked issue and decision file state different refund windows and whose linked notes state nothing definite (each disclosed as `conflicting` or `ambiguous`, no Spec finding resting on them), and a spec longer than the reviewer reads (INCOMPLETE, not PASS). Each records its `contract` checks (what code and the contract guarantee) and its `semantic` evaluation (the model's judgement) as separate checks. The fixture's own GitHub content stands in for the repository access grant; the public page needs outbound HTTPS from the reviewer. `--review-set general|spec` runs one group. Needs no GitHub or bridge access. Run it for any change to review analysis or its tools.
- `--evidence DIR`: writes run evidence (`acceptance.json`, Eve session streams, per-session diagnostics, and with `--review` each fixture's report), after scanning it for secrets.

`verify` also checks that the running reviewer image was built for the model selected in `.env`. Other commands: `pnpm factory status` (service state, health and the model the running reviewer was built with), `pnpm factory down` (stops services; never removes volumes or credentials). Never run `docker compose down -v`: the reviewer volumes hold Eve history and evidence.

### Connect the reviewer to the bridge

The reviewer holds no Board or Vercel credential and no GitHub App key. It reaches both through the deployed GitHub bridge with one secret, its reviewer access key: Board through the bridge's [Board gateway](docs/architecture.md#board-gateway) (`<bridge origin>/api/board-gateway`), and repositories through a short-lived read-only token the bridge mints for a review task the reviewer holds. Point it at the deployed bridge once and give both sides the same key:

```sh
pnpm factory bridge-access --url https://<bridge production domain>
# then, from apps/github (the command prints the path of the key file):
tr -d '\n' < <state dir>/reviewer/bridge-key | vercel env add REVIEWER_ACCESS_KEY production --sensitive
# and redeploy production (Deployments → ⋯ → Redeploy), so the bridge reads the new value
```

`bridge-access` stores the bridge URL once as `GITHUB_BRIDGE_URL` in `.env` (the repository-access route); the reviewer derives the Board gateway from the same origin. It prints both routes and the actor the reviewer writes as on Board, `<bridge principal>+reviewer`. The key is generated once in the state directory (0400) and never printed; `--rotate` replaces it (update the bridge variable too). The App also needs **Repository contents: Read-only** (see [Deploy the GitHub bridge](#deploy-the-github-bridge)).

### Work review tasks from Board

The reviewer claims review tasks from the team's hosted Board through the Board gateway (see [architecture](docs/architecture.md#board-task-execution)). Without a review channel its worker stays off and the reviewer only serves operators. To turn it on, give it the review channel and the bridge's principal, then start it:

```sh
pnpm factory board-setup --channel review --producer vercel:project:<bridge project id>:production
pnpm factory up
```

`board-setup` writes non-secret settings only: `BOARD_REVIEW_CHANNEL` and `BOARD_TRUSTED_PRODUCER`, the bridge producer actor `<principal>+github-bridge` (passing that actor itself is accepted too; a handle or any other profile is refused). It takes no Board credential and refuses `--token-file`, `--vercel-login`, `--team` and `--board-name`: the gateway fixes the board, profile and channel narrowing. It deletes `.state/reviewer/board-token` and the `BOARD_TEAM`/`BOARD_NAME` settings an earlier setup wrote.

The reviewer then logs `[board-worker] Board identity <actor>` (`<bridge principal>+reviewer`) and works one trusted ready task at a time: it records the attempt on the task, prepares the PR's pinned snapshot, reviews it in fresh Eve sessions against the repository's own rules and, when the PR identifies readable requirements, against those requirements in an independent Spec pass followed by a synthesis ([how](docs/architecture.md#review-analysis)), stores the report as `review-report.json` with a readable summary, and completes the task naming that report.

When the bridge URL or reviewer access key is missing, or the bridge rejects the key (401), a review task fails as a configuration problem (`config`) and the worker stops claiming until it is fixed and the reviewer restarted. When the bridge refuses one task's repository (not an enabled repository, the App not installed on it or lacking Contents read, a task the bridge did not admit) or GitHub refuses even a fresh token, only that task fails, as `access-refused` with the bridge's reason, and the worker goes on with other work. Repository caches live in the `reviewer-repos` volume; removing it only means cloning again.

Each task gets an execution budget: the review deadline (`REVIEW_DEADLINE_MINUTES` in `.env`, 20 minutes by default) and two transient retries, kept on the task so a restarted reviewer continues it. A task that cannot finish within it is failed with an INCOMPLETE evidence reply listing its attempts and Eve sessions; a question only a person can answer blocks it (`needs_input`). A provider login or configuration failure fails the task at once with its cause (found by the model check before an attempt, it releases the task instead) and stops the worker from claiming more work until you fix it (the log names the fix: `model-endpoint` for a client key the model endpoint rejects or cannot be read, renewing the provider login where the model endpoint runs, `bootstrap` or `bridge-access`) and restart the reviewer (`pnpm factory up`). A model endpoint that is only unavailable (unreachable, 429 or 5xx) fails nothing: the task goes back to ready and the time it waits does not count against its deadline. Reopen a failed task or unblock a held one on Board to review it again with a new budget.

To see the review channel while you debug, use the read-only Board views. They use your Vercel login, the board of the bridge's linked Vercel project (`apps/github`, or `--team`) and `BOARD_REVIEW_CHANNEL` from `.env` (else `review`):

```sh
pnpm factory board          # open review tasks: state, owner, lease
pnpm factory board read     # latest threads, with their labels (publication=…)
pnpm factory board tail     # live events until Ctrl-C: claims, completions
pnpm factory board whoami   # what Board lets you do, per channel
```

When `review` is closed to everyone but the bridge, Board refuses you too. Give yourself read access only: `npx @vercel/board@0.54.0 grants create --user <your Vercel email> --can 'review=read'`.

#### Hosted Board acceptance

`pnpm factory board-verify` proves the reviewer's Board lifecycle on the hosted board through the deployed bridge. Its trusted task is the one the bridge admits when you open the acceptance PR, so the task carries the bridge producer actor the reviewer trusts. Your Vercel login only observes, and cancels tasks as a person would.

Before the first run, push the fixture once:

1. Write the fixture repository: `pnpm factory board-verify --fixture-repository /tmp/board-verify-fixture`.
2. Push its two branches to an enabled acceptance repository (one in `GITHUB_ALLOWED_REPOSITORIES` with the App installed). The command prints the `git push` line. The fixture's commits are the same on every run.

The reviewer reads staged fixtures only while acceptance fixtures are on. Turn them on for the run, and off after it:

1. Add `REVIEW_ACCEPTANCE_FIXTURES=on` to `.env` and run `pnpm factory up`. `board-verify` refuses to start without it.
2. After the run, remove the line and run `pnpm factory up` again. While it is on, a fixture staged in the `reviewer-repos` volume for a bridge request id replaces that PR's content in its review.

Then run, with the reviewer up (`pnpm factory up`) and no acceptance PR open:

```sh
pnpm factory board-verify --team <team slug> [--board-name NAME] --repo OWNER/NAME \
  [--idle 90] [--wait 600] [--evidence docs/evidence/eve-board-task-execution/gateway]
```

The run stops the reviewer, then asks you to open the PR from `board-verify-change` into `board-verify-base` and prints the `gh pr create` line. Open it while the run waits. Each run needs a new PR, because the bridge reviews a PR head only once: close the PR from an earlier run first. The bridge URL, review channel and trusted producer come from `bridge-access` and `board-setup`. The reviewer access key comes from the state directory.

The run acts as the reviewer only through the bridge's Board gateway with the reviewer access key, as `<bridge principal>+reviewer`. What it checks:

- The reviewer's logged Board identity is the actor the gateway gives the key, and no other review work waits.
- The bridge admits the opened PR at the fixture's commits as the bridge producer.
- The run claims that task through the gateway with the shortest lease Board grants, starts the reviewer again, and stages the fixture's git bundle in the reviewer's workspace volume through `docker compose exec`, keyed by the task's request id. The reviewer's real review analysis (Eve, the review tools, model endpoint and model) then reads the task from the fixture instead of through repository access.
- While the run holds the task, and with only untrusted work on Board for `--idle` seconds (tasks by your login, one of them under the profile name `github-bridge`), the reviewer starts no model session, leaves the untrusted tasks unclaimed and leaves the held task alone.
- After the run releases its claim, the reviewer claims the task under a lease of at most five minutes, records it, reviews it in one fresh Eve session by the real analysis of the staged fixture (Standards review performed, the changed file inspected), and completes it with a contract-valid report whose digest the completion names. The thread, report and reviewer logs carry no credential.
- The gateway refuses the reviewer's key for task creation, a top-level post, an edit of the bridge's task, a label change, and reading or replying to a thread in another channel. The refused requests change nothing on Board.

Real analysis takes minutes, so `--wait` defaults to 600 seconds. Afterwards the run cancels its tasks that are still open, deletes the thread it posted in the other channel, clears the fixtures and starts the reviewer again if it is stopped. The completed review is published on the acceptance PR as any other. Evidence is scanned for secrets before it is written.

Claim loss mid-attempt, takeover of a lapsed claim, bounded retries and restart recovery need several trusted tasks at once. The bridge admits one task per PR head, so these are proven only against the local backend (`agents/reviewer/src/review-worker.test.ts`, `review-recovery.test.ts`).

The run is rehearsed in `infra/src/board-acceptance.rehearsal.test.ts`: the built bridge functions, the GitHub double, a local Board, and the reviewer's Board runtime as its own process with a scripted model. The hosted run is still pending the bridge's deployment: it is the first proof of the gateway's refusals on Vercel's board.

### What bootstrap creates

| Item                         | Location                     | Notes                                                                            |
| ---------------------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| Reviewer operator key        | `.state/reviewer/eve-key`    | bearer key for the reviewer API; mode 0400, directory 0700                       |
| Model endpoint key           | `.state/reviewer/model-key`  | empty until `pnpm factory model-endpoint` copies it; mounted as a Compose secret |
| Reviewer access key (bridge) | `.state/reviewer/bridge-key` | empty until `pnpm factory bridge-access`; mounted as a Compose secret            |
| Compose settings             | `.env`                       | non-secret: state dir, model endpoint URL, model, port, retention, uid/gid       |

`.state/` and `.env` are gitignored and excluded from image builds. Set `--state-dir` to keep state elsewhere.

On Linux hosts, Compose secrets keep their host owner and 0400 mode, so bootstrap records your uid/gid (`REVIEWER_UID`/`REVIEWER_GID`) and the reviewer image's `node` user is built with them. Run bootstrap and `up` as the non-root user that owns `.state/`: bootstrap refuses root, and `bootstrap`/`up` stop with the fix if the secret files are owned by a different uid than the reviewer runs as. On macOS, Docker Desktop maps file ownership, so the reviewer keeps the image's uid 1000.

The reviewer never runs as root: a uid or gid of 0 (or a zero-padded or non-numeric id) is refused by bootstrap, by every command that reads `.env`, and by the image build itself, and `verify` checks the numeric ids of the running reviewer process against `.env`.

`.env` is the only source of these settings. Compose would prefer a variable exported in your shell, so every `pnpm factory` command except `bootstrap` refuses to run while an exported `FACTORY_STATE_DIR`, `MODEL_ENDPOINT_URL`, `REVIEWER_MODEL`, `REVIEWER_PORT`, `DIAGNOSTIC_RETENTION_DAYS`, `REVIEWER_UID` or `REVIEWER_GID` disagrees with it. Unset the variable, or change the setting with `pnpm factory bootstrap`.

#### Changing the reviewer uid on an existing host

Docker copies the image's ownership into the reviewer's named volumes only when they are first created. If bootstrap later records a different uid (for example, re-run as another Linux user), the existing Eve history, evidence and repository caches stay owned by the old uid and the reviewer could not write them. `bootstrap` and `up` check the reviewer volumes read-only and stop, naming the volume. They never change ownership or delete anything. Either run bootstrap as the user who owns the volumes, or hand the contents to the new uid explicitly (this keeps the data):

```sh
docker run --rm --volume=access-guild-factory_reviewer-data:/volume <reviewer base image> chown -R <uid>:<gid> /volume
docker run --rm --volume=access-guild-factory_reviewer-evidence:/volume <reviewer base image> chown -R <uid>:<gid> /volume
docker run --rm --volume=access-guild-factory_reviewer-repos:/volume <reviewer base image> chown -R <uid>:<gid> /volume
```

The error message prints these commands with the pinned base image and your ids. Never remove these volumes to get past the check.

### Model selection

The reviewer uses `gpt-6.2-sol` through the model endpoint's OpenAI-compatible route; the endpoint must serve that model id. Eve compiles the model into the image (and records it as the image label `io.access-guild.reviewer.model`), so change it with `pnpm factory bootstrap --model <id>` followed by `pnpm factory up` (rebuild). `status` and `up` report the model of the running image; `status` flags an image that no longer matches `.env`, and commands refuse a `REVIEWER_MODEL` exported in your shell that disagrees with `.env` (see above). There is no fallback provider: an unavailable model fails the turn with `MODEL_CALL_FAILED`.

## Diagnostics

### Where history and evidence live

| Data                      | Where                                                         | Lifecycle                                                       |
| ------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| Eve session history       | volume `access-guild-factory_reviewer-data` (Eve local World) | Kept by Eve (`retention: "default"`); not pruned by the factory |
| Local diagnostic evidence | volume `access-guild-factory_reviewer-evidence`               | Factory retention, default 30 days                              |
| Repository caches         | volume `access-guild-factory_reviewer-repos`                  | Bare clones and attempt snapshots; disposable, never executed   |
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

The bridge (`apps/github`) is its own Vercel project and never part of Compose. It admits eligible newly opened, non-draft PRs of enabled repositories as review tasks on Board ([how](docs/architecture.md#github-bridge)). It reviews each PR head once. When a review fails, the PR author closes and reopens the PR to get a [review retry](docs/architecture.md#review-retry); nothing else retries it. Every five minutes it [reconciles](docs/architecture.md#reconciliation) enabled repositories' open PRs with Board, so missed deliveries are recovered without duplicate work. When the reviewer completes a review task with an accepted report, a hosted Board watcher wakes the bridge, which [publishes](docs/architecture.md#publication) the report as one review on the reviewed commit (an approval for a PASS, a comment otherwise) and records the publication status on the task. The PR shows 👀 while the reviewer holds its task, then 👍, 👎 or 😕 for the verdict. Before the review, the bridge posts the explainer's [walkthrough](docs/architecture.md#publication) of the change as one PR comment, edited for each new head. Every five minutes it also [recovers](docs/architecture.md#publication) deliveries a missed wake-up, a GitHub outage or a crash left unfinished, from the saved report and without a second review. Each five-minute schedule is a Vercel Cron Job, which needs a **Pro or Enterprise** team: Hobby allows cron jobs at most daily and fails the deployment. Setting it up is an explicit operator step: nothing in `pnpm validate` or tests touches GitHub, Vercel or the hosted Board.

1. **GitHub App** (owner account of the repositories): webhook URL `https://<production domain>/api/github/webhook`, a random webhook secret (keep a copy in a private file outside the repository for acceptance), repository permissions **Pull requests: Read and write** (read for admission; write only to publish reviews, an approval for a PASS and a comment otherwise, to dismiss the App's own earlier approvals, and the PR reactions that show review progress), **Issues: Read-only** (the reviewer reads issues a PR closes or links as its specification), **Metadata: Read-only** (always granted) and **Contents: Read-only** (the reviewer's repository access), optionally **Checks: Read-only** and **Commit statuses: Read-only** so reviews can cite existing CI results, event subscription **Pull request**. Install it on **selected repositories** only. Create the App before the bridge has a domain with the webhook inactive: GitHub then hides the event subscriptions, so turn the webhook on with its URL and subscribe to **Pull request** once the domain exists. An App that was already installed and subscribed to **Issue comment** for manual re-review can drop that subscription: the bridge now ignores comments. Note the App ID and generate a private key.
2. **Vercel project**: import the repository in the Vercel dashboard (Git integration), or from `apps/github` `vercel link` a new project, with Root Directory `apps/github` and Framework Preset "Other"; keep "Include files outside the root directory" on (the bridge uses the workspace's `packages/contracts`). `vercel.json` sets install and build; the build writes Build Output API functions with Node.js 24 and the reconciliation cron job.
3. **Production environment variables** (mark secrets sensitive):

   | Variable                      | Value                                                                                                                                               |
   | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `GITHUB_APP_ID`               | App ID (or client ID)                                                                                                                               |
   | `GITHUB_APP_PRIVATE_KEY`      | secret: the App's PEM private key; `\n`-escaped newlines are accepted                                                                               |
   | `GITHUB_WEBHOOK_SECRET`       | secret: the App's webhook secret                                                                                                                    |
   | `GITHUB_ALLOWED_REPOSITORIES` | enabled repositories, comma separated: `owner/name` for one repository, `owner/*` for every repository the App installation on that account reaches |
   | `BOARD_REVIEW_CHANNEL`        | review channel, e.g. `review`; the Board gateway narrows the reviewer to it                                                                         |
   | `BOARD_NAME`                  | optional: a named team board instead of the default one (must exist)                                                                                |
   | `BOARD_PRODUCER_PROFILE`      | optional: producer profile, default `github-bridge`                                                                                                 |
   | `GITHUB_API_URL`              | optional: GitHub API base, default `https://api.github.com`                                                                                         |
   | `CRON_SECRET`                 | secret: random letters and digits, at least 16; authenticates the scheduled routes                                                                  |
   | `REVIEWER_ACCESS_KEY`         | secret: the reviewer's key (`pnpm factory bridge-access`) for repository access and the Board gateway, 32+ chars; unset, both refuse every request  |
   | `BOARD_REVIEWER_ACTOR`        | the reviewer's Board actor, `<bridge principal>+reviewer` (what the Board gateway writes as); only its completions publish                          |
   | `BOARD_PUBLICATION_WATCHER`   | optional: `paused` only to prove scheduled publication recovery (no watcher)                                                                        |

   The Board gateway (`/api/board-gateway/…`, [how](docs/architecture.md#board-gateway)) uses `BOARD_REVIEW_CHANNEL`, `REVIEWER_ACCESS_KEY` and `BOARD_NAME`, and the deployment's own Board access below: it writes as `<bridge principal>+reviewer`.

   The Board function (`/api/board/…`, [how](docs/architecture.md#publication)) runs the publication watcher. It uses `BOARD_REVIEW_CHANNEL`, `BOARD_REVIEWER_ACTOR` and `BOARD_PUBLICATION_WATCHER`, and writes as `<bridge principal>+github-publisher`.

   Vercel sends `CRON_SECRET` to scheduled runs as `Authorization: Bearer <value>`; keep a copy in a private file outside the repository for `bridge-reconcile` and acceptance. A deployment keeps the value it was built with, so redeploy after changing it.

4. **Board access**: the production deployment authenticates to Board with its own OIDC token as `vercel:project:<project id>:production` (the project id is in `apps/github/.vercel/project.json`); no Board token is stored. Board's default grant g2 already lets team projects post and label, but it also lets every other project, previews included, do so. Narrow it so only the bridge writes the review channel, for example `npx @vercel/board@0.54.0 grants create --project <bridge project> --environment production --can 'review=read,post,label'` plus closing `review` to other projects (`npx @vercel/board@0.54.0 grants explain review` shows what decides it; `vercel board` works too on a CLI release that carries it). Reviewers trust the bridge producer actor `<principal>+github-bridge` (`board-setup --producer <principal>` writes it), never a display name alone; the gateway's own writes as `<principal>+reviewer` are not trusted. Superseding obsolete tasks needs nothing more: `read` lists them, `label` marks them, and canceling is the owner's right. Keep `BOARD_PRODUCER_PROFILE` unchanged once tasks exist, since a profile can cancel only the tasks it made.
5. **Deployment Protection**: GitHub cannot log in. Use Standard Protection (production domains stay public) and point the webhook at the production domain, never a generated per-deployment URL, which Standard Protection protects. Cron jobs invoke the production deployment.
6. **Deploy**: `vercel deploy --prod` from `apps/github` (or the Git integration). The build registers two cron jobs every five minutes (`*/5 * * * *`, UTC): `/api/github/reconcile` and `/api/github/publication-recovery` (a 300 s function, within the Pro default); check them on the project's **Schedules → Cron Jobs** tab or with `vercel crons list`. Keep cron jobs enabled there.
7. **Publication watcher**: the build adds the Board function at `/api/board` (Vercel's Board API wakes it at `/api/board/wake`). Register its watcher once after the first production deploy, and again whenever the watcher set changes: `curl -X POST https://<production domain>/api/board/watchers`. The deployment registers it with its own OIDC token; the request itself carries no authority. A wake-up carries nothing either: the deployment pulls what matched from Board with its own credentials. `BOARD_REVIEWER_ACTOR` is the actor the reviewer completes tasks as: the bridge's own principal plus the `reviewer` profile, which the Board gateway gives every reviewer call (`pnpm factory bridge-access` prints it). Publication writes its records as the bridge principal's `github-publisher` profile, which the review channel's grant for the bridge (`read,post,label`) already covers.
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
  [--expect-supersession] \
  [--missed-pr <PR opened while the webhook was inactive> \
   --cron-secret-file <private copy of CRON_SECRET> [--schedule-wait 660]] \
  [--evidence docs/evidence/github-review-intake]
```

It waits for the task GitHub's own signed delivery created for the PR's current head, checks the task owner is exactly the bridge principal and its review request is valid and secret-free, sends an unsigned delivery (which must be refused by the bridge itself, not by Deployment Protection), a tampered one and signed `opened` and `synchronize` replays (same task, no second one), checks the optional draft, fork and disallowed-repository cases, then claims the task from the trusted producer and releases it (as the reviewer with `--repository-access`, see below). To prove supersession, push a commit to the PR after its first task was admitted and pass `--expect-supersession`: every older head's task must then be canceled (or completed) and labelled `superseded-by` the current head. The webhook secret is never printed or written to evidence.

Every signed delivery it sends that admits or finds a task (the `opened` and `synchronize` replays and the fork case) is timed from sending to the bridge's full answer; the run fails if any takes GitHub's 10 s delivery deadline or longer, and the evidence records each measured `durationMs` and the slowest. GitHub's own deliveries are timed only by GitHub: check their duration under the App's **Advanced → Recent Deliveries** for the PR's `opened` and `synchronize` deliveries, which must show a 2xx response well under 10 s.

With `--repository-access` (after `pnpm factory bridge-access` and setting `REVIEWER_ACCESS_KEY`), the run claims the task as the reviewer through the bridge's Board gateway (`/api/board-gateway`) with the reviewer's key instead of with your login, so repository access is checked with the reviewer's real claim (`<bridge principal>+reviewer`). While it holds that claim, the run checks that a wrong key is refused, that the reviewer's key gets a token for exactly the task's repository with read permissions only, that the token reads the PR's head commit, cannot write (it tries to create an unreferenced blob) and cannot read `--disallowed-repo`, and that access is refused once the claim is released. Neither the key nor the token is printed or written to evidence.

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

It registers the watcher through the bridge's Board route and checks Board lists it for the bridge principal (your account needs `manage` in the channel to list registrations), waits for the reviewer to complete the bridge's task for the PR's current head, then for a `published` publication record by `<bridge principal>+github-publisher`. It checks the task stayed completed with its result and has the `publication=published` label, that GitHub has that review on the reviewed commit as an APPROVE for a PASS verdict or a COMMENT otherwise, that exactly one review on the PR carries the publication's marker, that the body states verdict, confidence, explanation and spec coverage, that inline comments sit only on the report's locations while every finding appears, and that no credential leaks. Last, it makes a forged completion as you (not the bridge) with a copy of the report and sends a forged `POST /api/board/wake`, and checks neither publishes or records anything. The forged task stays completed on Board as evidence. The token file is never printed or written to evidence.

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

Pending until the operator runs it: no complete deployed journey has been observed yet (status and what to record: [evidence](docs/evidence/github-review-publication/README.md)). `pnpm factory journey-verify` proves the whole path once on real services: a signed GitHub PR event, a trusted Board review task, a claimed real Eve review through the model endpoint, an accepted report on the completed task, the hosted watcher, and a GitHub COMMENT review with its Board publication record. It composes `bridge-verify` and `publication-verify` and does not repeat their checks.

Prerequisites, all set up as described above:

1. The bridge deployed with every production variable, including `BOARD_REVIEWER_ACTOR` and `REVIEWER_ACCESS_KEY`, its watcher registered, its cron jobs enabled.
2. The reviewer pointed at the deployed bridge and the bridge's producer actor: `pnpm factory board-setup --channel <channel> --producer vercel:project:<project id>:production` (it writes the bridge producer actor `…+github-bridge`) and `pnpm factory bridge-access --url https://<production domain>`. `journey-verify` checks the reviewer's `.env` and stops with a blocker if they point elsewhere.
3. A controlled repository, enabled in `GITHUB_ALLOWED_REPOSITORIES`, with the App installed, a repository rule file (`AGENTS.md` or a coding standard) and these seeded open, non-draft PRs, opened while the reviewer is stopped:
   - `--general-pr`: a change with a defect against the repository's own rules and no linked specification. Expected: a disclosed general review (spec `unavailable`), no requirement invented.
   - `--spec-pr`: a change that closes an issue in the same repository stating its requirements, with one seeded Standards defect and one seeded Spec miss. Expected: verdict FAIL with a blocking Standards finding citing the rule and a blocking Spec finding quoting the requirement.
   - `--incomplete-pr`: a change whose changed code the reviewer cannot read (for example a changed source file with NUL bytes, which git reads as binary). Expected: an INCOMPLETE report published as not a full review, or a failed task with INCOMPLETE evidence and nothing published. Never PASS.
   - optional: a fork PR (`--fork-pr`).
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
  --disallowed-repo <owner>/<other> --fork-pr <N> \
  --repository-access [--github-token-file <read-only token for a private repository>] \
  [--intake-wait 120] [--wait 1800] [--denied-wait 60] \
  --evidence docs/evidence/github-review-publication/journey
```

In order, it:

1. Lists blockers: a bridge URL that is not https, reviewer settings (`BOARD_REVIEW_CHANNEL`, `BOARD_TRUSTED_PRODUCER`, `GITHUB_BRIDGE_URL`) that do not match this journey, options left out, companion runs without passing evidence, and checks nothing can prove on demand yet (headless provider credential refresh). It checks that Compose defines only the reviewer (the model endpoint runs outside this project). A configuration blocker stops the run here.
2. Runs `bridge-verify` on the general PR with the reviewer stopped: signed intake, unsigned and tampered deliveries refused, replays deduplicated, disallowed repository refused, the fork PR, repository access.
3. Registers the publication watcher, then starts the reviewer (`pnpm factory up`) and records its model.
4. For each seeded PR, waits until its review tasks settle, then runs `publication-verify` (the forged completion and wake-up only once) and judges the accepted report: confidence 1–5 with its rationale, bound to the reviewed commit; the reviewer's static inspection stated apart from CI evidence; the trace from task to attempt, local Eve sessions, report digest and GitHub review; the PR's expectation above; and one published review per completed task (a review retry is its own review).

It writes `journey-acceptance.json` (and the composed commands' own evidence under `intake/` and `publication-pr-<N>/`): the run kind, the model and settings used, every check, the blockers, the trace, and the behaviors proven only by deterministic fault injection, listed apart. It prints `Journey: PASS` and exits 0 only when every check passed and nothing is blocked; `BLOCKED` means the checks it could run passed but something is unproven. Secrets are never printed or written. The reviewer's tasks, reports and the GitHub reviews stay as evidence.

`infra/src/journey-acceptance.test.ts` rehearses the command against the built bridge functions, the GitHub double, a local Board and the reviewer's real Board worker with a stand-in analysis; its evidence says `rehearsal`, and a rehearsal is always blocked from passing.

## Contributing

Read [AGENTS.md](AGENTS.md) and [coding standards](CODING_STANDARDS.md). `pnpm validate` runs format/lint, typecheck, tests and build, as CI does.
