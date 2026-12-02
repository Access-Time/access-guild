# Set up the factory

This guide takes you from nothing to a working PR reviewer. Do the steps in order. Each step ends with a check. Do not go to the next step until the check passes.

The [README](../README.md) is the full reference for each command. This guide gives the order, the checks, and what is proven.

## What you set up

```mermaid
flowchart LR
    ME[model endpoint<br/>provider login]
    subgraph Host["Your machine (Docker)"]
        R[reviewer<br/>Eve agent]
    end
    subgraph Vercel
        B[GitHub bridge]
        BD[(Board)]
    end
    GH[GitHub App<br/>enabled repositories]
    R -- URL + client key --> ME
    R -- reviewer access key --> B
    B -- OIDC --> BD
    GH -- signed webhook --> B
    B -- COMMENT review --> GH
```

| Part           | Where               | Holds                                              |
| -------------- | ------------------- | -------------------------------------------------- |
| model endpoint | outside the factory | the provider login, the client key it issued       |
| reviewer       | your machine        | Eve history and evidence, the two keys it is given |
| GitHub bridge  | Vercel project      | GitHub App key, webhook secret, Board access       |
| Board          | Vercel team         | review tasks, reports, publication records         |
| GitHub App     | GitHub owner        | the permissions on the enabled repositories        |

## Before you start

You need:

- A Vercel team on the **Pro or Enterprise** plan, with Board. The five-minute cron jobs fail to deploy on Hobby.
- An owner account on GitHub for the repositories to review.
- A running OpenAI-compatible model endpoint, and a file with the client key it issued for the reviewer.
- Docker with Compose v2, Node 24, pnpm 10, the Vercel CLI (`vercel login` done) and `gh`.

Check:

```sh
node -v          # v24.x
pnpm -v          # 10.x
docker compose version
vercel whoami
```

> [!NOTE]
> Node 24.5 makes Board's local backend fail in tests with `column index out of range`. Use a later Node 24 release.

## Step 1: Install

```sh
pnpm install
pnpm validate
```

Check: `pnpm validate` passes.

> [!WARNING]
> At the moment `pnpm validate` fails at the `infra` typecheck (3 errors). `board-verify` and its tests still use manual review, which was removed. See [Known gaps](#known-gaps).

## Step 2: Get the model endpoint URL and key

The model endpoint runs outside the factory. It holds the provider login. The factory needs only two things from it:

- its base URL;
- a file with the client key it issued for the reviewer.

Choose the URL form:

| Where the endpoint runs | URL form                                |
| ----------------------- | --------------------------------------- |
| another host            | `https://<host>/v1`                     |
| this machine            | `http://host.docker.internal:<port>/v1` |

The factory refuses plain `http://` for every other host. This keeps the key off a real network in clear text.

For an endpoint on this machine, publish its port on the host. On Linux, it must listen on an address the Docker bridge reaches, not only on `127.0.0.1`.

Check: from your machine, `curl -s -o /dev/null -w '%{http_code}\n' <base URL>/models` prints `401`. The endpoint is up and wants a key. For `host.docker.internal`, use `localhost` in this check.

## Step 3: Set up the reviewer's local credentials

1. Make the local credentials. The command is safe to run again. It never prints a secret.

   ```sh
   pnpm factory bootstrap
   ```

2. Point the reviewer at the model endpoint. Use the URL from step 2:

   ```sh
   pnpm factory model-endpoint --url <base URL> --key-file <file holding the client key>
   ```

Check: `.env` has `MODEL_ENDPOINT_URL`. It has no `MODEL_NETWORK` and no `PROXY_AUTH_VOLUME`.

> [!NOTE]
> An `.env` from an older setup can name `MODEL_NETWORK` or `PROXY_AUTH_VOLUME`. The factory does not read them, and `model-endpoint` or `bootstrap` removes them. The old `access-guild-factory_reviewer-board` volume is not used either. Do not remove volumes to clean up: `access-guild-factory_reviewer-data` holds Eve history.

## Step 4: Make the GitHub App

On the owner account of the repositories, make a GitHub App:

| Setting                 | Value                                                                           |
| ----------------------- | ------------------------------------------------------------------------------- |
| Webhook URL             | `https://<production domain>/api/github/webhook` (you get the domain in Step 5) |
| Webhook secret          | a random value. Keep a copy in a private file outside the repository.           |
| Pull requests           | Read and write (write only for COMMENT reviews)                                 |
| Issues                  | Read-only                                                                       |
| Contents                | Read-only                                                                       |
| Metadata                | Read-only                                                                       |
| Checks, Commit statuses | Read-only (optional)                                                            |
| Events                  | Pull request                                                                    |

1. Install it on **selected repositories** only.
2. Write down the App ID.
3. Generate a private key.

Check: the App shows the installed repositories and the permissions above.

## Step 5: Link the bridge's Vercel project

```sh
cd apps/github
vercel link
```

Use Root Directory `apps/github` and Framework Preset "Other". Keep "Include files outside the root directory" on.

Write down:

- the project id, from `apps/github/.vercel/project.json`;
- the production domain, for example `https://<project>.vercel.app`.

The bridge's Board principal is `vercel:project:<project id>:production`.

Then:

1. Set the webhook URL in the GitHub App to `https://<production domain>/api/github/webhook`.
2. Set **Deployment Protection** to Standard Protection. GitHub cannot log in, so the production domain must stay public.

## Step 6: Connect the reviewer to the bridge

These commands only write local settings. They do not call the bridge.

```sh
pnpm factory board-setup --channel review --producer vercel:project:<project id>:production
pnpm factory bridge-access --url https://<production domain>
```

`board-setup` makes the reviewer trust only tasks by `<principal>+github-bridge`. `bridge-access` makes the reviewer access key and prints:

- the Board gateway URL, `https://<production domain>/api/board-gateway`;
- the reviewer's Board actor, `vercel:project:<project id>:production+reviewer`;
- the path of the key file.

Write down the reviewer's Board actor. You need it in Step 7.

## Step 7: Set the bridge variables and deploy

From `apps/github`, add the production variables. Mark secrets sensitive.

| Variable                      | Value                                                       |
| ----------------------------- | ----------------------------------------------------------- |
| `GITHUB_APP_ID`               | the App ID                                                  |
| `GITHUB_APP_PRIVATE_KEY`      | secret: the App's PEM private key                           |
| `GITHUB_WEBHOOK_SECRET`       | secret: the App's webhook secret                            |
| `GITHUB_ALLOWED_REPOSITORIES` | `owner/name` or `owner/*`, comma separated (see below)      |
| `BOARD_REVIEW_CHANNEL`        | `review`                                                    |
| `CRON_SECRET`                 | secret: 16+ random letters and digits. Keep a private copy. |
| `REVIEWER_ACCESS_KEY`         | secret: from the key file of Step 6                         |
| `BOARD_REVIEWER_ACTOR`        | the reviewer's Board actor from Step 6                      |

`owner/*` enables every repository of that account. The App installation decides which ones: with **All repositories**, every repository of the account is reviewed; with **Only select repositories**, only those you select. Archived repositories are skipped. Example: `access-time/*, partner/one-repo`.

For the key, use the file. Do not paste it:

```sh
vercel env add REVIEWER_ACCESS_KEY production --sensitive < <state dir>/reviewer/bridge-key
```

Then:

1. Narrow Board access so that only the bridge writes the review channel:

   ```sh
   npx @vercel/board@0.54.0 grants create --project <bridge project> \
     --environment production --can 'review=read,post,label'
   npx @vercel/board@0.54.0 grants explain review
   ```

   Also close `review` to other projects. The default grant lets every project post, previews too.

2. Deploy:

   ```sh
   vercel deploy --prod
   ```

3. Register the publication watcher. Do this after the first deploy, and again when the watcher set changes:

   ```sh
   curl -X POST https://<production domain>/api/board/watchers
   ```

Check:

- `vercel crons list` shows `/api/github/reconcile` and `/api/github/publication-recovery`, every five minutes.
- A reconcile run passes:

  ```sh
  pnpm factory bridge-reconcile --url https://<production domain>/api/github/reconcile \
    --cron-secret-file <private copy of CRON_SECRET>
  ```

## Step 8: Start the reviewer and prove the local runtime

`up` needs the bridge URL and the reviewer access key from Step 6, so the reviewer starts only now.

```sh
pnpm factory up
pnpm factory status
pnpm factory verify
```

Check:

- The reviewer log shows `[board-worker] Board identity <project principal>+reviewer`.
- `verify` passes. This proves that:
  - the model endpoint and the reviewer refuse missing or bad keys;
  - one real, authenticated Eve turn works through the model endpoint;
  - the turn leaves session history and evidence;
  - the container is hardened, and no secret is in the image, the logs or the reviewer's environment.

Then prove the review analysis with the real model. It needs no GitHub access:

```sh
pnpm factory verify --review --evidence docs/evidence/<run name>
```

Check: the fixture reviews come back with the expected verdicts (FAIL, INCOMPLETE, and the Spec cases).

## Step 9: Prove the hosted path

Run these in order. Each one adds to the one before. Keep `--evidence` on each run. `journey-verify` reads that evidence.

| #   | Command                                           | Proves                                                                        | Status       |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------ |
| 1   | `bridge-verify` (reviewer stopped)                | signed intake, refused unsigned and tampered deliveries, no duplicates        | not run      |
| 2   | `bridge-verify --repository-access`               | the reviewer's key gets a read-only token for the task's repository only      | not run      |
| 3   | `bridge-verify --missed-pr`                       | the cron job admits a PR whose webhook was missed                             | not run      |
| 4   | `publication-verify`                              | a completed review is published once as a COMMENT review; forged ones are not | not run      |
| 5   | `publication-verify --recovery`                   | the cron job publishes a completion whose wake-up was missed                  | not run      |
| 6   | `verify --restart --provider-failure --retention` | history survives restarts; a model failure is visible; retention works        | not run      |
| 7   | `board-verify`                                    | the reviewer's Board lifecycle on the hosted Board                            | **broken**   |
| 8   | `journey-verify`                                  | the full path, GitHub to Board to reviewer to GitHub                          | blocked by 7 |

The full options for each command are in the README: [Hosted acceptance](../README.md#hosted-acceptance), [Hosted publication acceptance](../README.md#hosted-publication-acceptance) and [Deployed review journey](../README.md#deployed-review-journey).

## Step 10: First real review

1. Open a non-draft PR in an enabled repository.
2. On Board, see the review task in the `review` channel. The bridge is its owner.
3. In the reviewer log, see the claim, the review and the completion.
4. On the PR, see one COMMENT review on the reviewed commit.
5. On the task, see the `publication=published` label.

If a review fails, close and reopen the PR to retry it. Nothing else retries it. A new commit on the PR gets a new review and supersedes the old task.

## Known gaps

- **`board-verify` cannot pass.** It makes trusted tasks with signed `@reviewer review` comments. The bridge now ignores comments. Because of this:
  - `pnpm validate` fails at the `infra` typecheck;
  - `infra/src/board-acceptance.rehearsal.test.ts` fails;
  - `journey-verify` can only report `BLOCKED`, because it needs `board-verify` evidence.
- **Nothing has run on hosted services yet.** All proof so far is local: unit tests and rehearsals with a local Board and a GitHub double.
- **Unconfirmed Vercel behaviour:**
  - the watcher wake-up through Deployment Protection;
  - whether hosted `task.completed` events name the completing actor;
  - the hosted `duplicate_id` behaviour;
  - whether the plan allows the 300 s publication recovery function.
