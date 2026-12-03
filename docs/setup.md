# Set up the factory

This guide takes you from nothing to a working PR reviewer. Do the steps in order. Each step ends with a check. Do not go to the next step until the check passes.

Steps 2–4 are one-time manual steps outside this repository: the model endpoint, the GitHub App and the bridge's Vercel project. Step 5 is one command, `pnpm factory setup`, which does the local setup and starts the reviewer.

This guide gives the order, the checks and what is proven. `pnpm factory --help` lists every command and its options.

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
    R -- session token<br/>(paired agent key) --> B
    B -- OIDC --> BD
    GH -- signed webhook --> B
    B -- review, reactions --> GH
```

| Part           | Where               | Holds                                                            |
| -------------- | ------------------- | ---------------------------------------------------------------- |
| model endpoint | outside the factory | the provider login, the client key it issued                     |
| reviewer       | your machine        | repository caches, the model client key, its own agent key       |
| GitHub bridge  | Vercel project      | GitHub App key, webhook secret, agent admin secret, Board access |
| Board          | Vercel team         | review tasks, reports, publication records, the agent registry   |
| GitHub App     | GitHub owner        | the permissions on the enabled repositories                      |

## Before you start

You need:

- A Vercel team on the **Pro or Enterprise** plan, with Board. The five-minute cron jobs fail to deploy on Hobby.
- Owner or admin rights on the GitHub user or organization that owns the repositories to review.
- A running OpenAI-compatible model endpoint, and a file with the client key it issued for the reviewer.
- Docker with Compose v2, Node 24 and pnpm 10.

Optional:

- The Vercel CLI, with `vercel login` done. This guide uses it for the bridge setup, but the Vercel dashboard can do every step. The Board debug views (`pnpm factory board`) and the hosted acceptance runs need your Vercel login. The factory never changes your Vercel project: it only prints the commands for you to run.
- `gh`, for the acceptance runs that open pull requests.

Check:

```sh
node -v          # v24.x, but not v24.5
pnpm -v          # 10.x
docker compose version
vercel whoami    # only if you use the Vercel CLI
```

> [!NOTE]
> Node 24.5 makes Board's local backend fail in tests with `column index out of range`. Use a later Node 24 release. With Homebrew, install `node@24`, not `node`.

Keep the private files of Steps 3 and 4 in one folder outside every repository:

```sh
mkdir -p ~/.access-guild && chmod 700 ~/.access-guild
```

## Step 1: Install

Use the checkout you will keep. Step 5 writes the reviewer's credentials into it (`.env` and `.state/`).

```sh
pnpm install
pnpm validate
```

Check: `pnpm validate` passes.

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

Check: from your machine, `curl -s -o /dev/null -w '%{http_code}\n' <base URL>/models` prints `401`. The endpoint is up and wants a key. For `host.docker.internal`, use `localhost` in this check. Step 5 checks the key too.

## Step 3: Make the GitHub App

1. Make a webhook secret:

   ```sh
   openssl rand -hex 32 | tr -d '\n' > ~/.access-guild/github-webhook-secret
   chmod 600 ~/.access-guild/github-webhook-secret
   ```

2. On the owner account, open **Settings → Developer settings → GitHub Apps → New GitHub App**. For an organization: `https://github.com/organizations/<org>/settings/apps/new`.

   | Setting                           | Value                                                          |
   | --------------------------------- | -------------------------------------------------------------- |
   | GitHub App name                   | the name the reviews show, for example `Access Guild Reviewer` |
   | Homepage URL                      | any URL                                                        |
   | Callback URL, Setup URL, OAuth    | empty; "Request user authorization" off                        |
   | Webhook → Active                  | **off for now**. The bridge has no domain until Step 4.        |
   | Webhook secret                    | the contents of `~/.access-guild/github-webhook-secret`        |
   | Pull requests                     | Read and write (reviews and PR reactions)                      |
   | Issues                            | Read-only                                                      |
   | Contents                          | Read-only                                                      |
   | Metadata                          | Read-only                                                      |
   | Checks, Commit statuses           | Read-only (optional)                                           |
   | Organization, account permissions | none                                                           |
   | Where can this App be installed?  | Only on this account                                           |

   GitHub shows **Subscribe to events** only while the webhook is active. You subscribe to **Pull request** in Step 4.

3. Click **Create GitHub App**. Write down the **App ID**. It is not secret.
4. Click **Generate a private key**, and move the downloaded file:

   ```sh
   mv ~/Downloads/<app name>.*.private-key.pem ~/.access-guild/github-app.pem
   chmod 600 ~/.access-guild/github-app.pem
   ```

5. Click **Install App**, choose the owner account, and choose the repositories. Start with **Only select repositories**. With `owner/*` in Step 4, the installation decides which repositories are reviewed, and you can add more later without a redeploy.

Check: the App shows the installed repositories and the permissions above. You have the App ID, `~/.access-guild/github-app.pem` and `~/.access-guild/github-webhook-secret`.

## Step 4: Make the bridge's Vercel project

### Create the project

Choose one:

- **Dashboard:** **Add New → Project**, import the repository, and choose your Pro team.
- **CLI:** `cd apps/github && vercel link`, then answer "Link to existing project?" with No.

Use these settings:

| Setting                                       | Value               |
| --------------------------------------------- | ------------------- |
| Root Directory                                | `apps/github`       |
| Framework Preset                              | Other               |
| Include files outside the root directory      | On                  |
| Node.js Version                               | 24.x                |
| Deployment Protection → Vercel Authentication | Standard Protection |

Leave Build and Output Settings as they are: `apps/github/vercel.json` sets them. Standard Protection keeps the production domain public, which GitHub needs, and protects previews.

With the dashboard, the first deploy runs without variables. The bridge then answers every request with an error until you set the variables below. This is expected.

Write down:

- the **project id** (`prj_…`), from **Settings → General**, or from `apps/github/.vercel/project.json` after `vercel link`;
- the **production domain**, for example `https://<project>.vercel.app`, from **Settings → Domains**.

The bridge's Board principal is `vercel:project:<project id>:production`.

Link this checkout to the project, so that `vercel env` commands and Step 5 find it:

```sh
cd apps/github
vercel link --scope <team> --project <project name> --yes
```

### Turn the GitHub webhook on

In the GitHub App, open **General**:

1. Turn **Webhook → Active** on.
2. Set the webhook URL to `https://<production domain>/api/github/webhook`. Use the production domain, never a per-deployment URL: Standard Protection protects those, and GitHub cannot log in. Check that the secret is still there.
3. Under **Permissions & events → Subscribe to events**, tick **Pull request**.
4. Save.

### Set the variables

Make a cron secret and the agent admin secret:

```sh
openssl rand -hex 24 | tr -d '\n' > ~/.access-guild/cron-secret && chmod 600 ~/.access-guild/cron-secret
openssl rand -hex 32 | tr -d '\n' > ~/.access-guild/admin-secret && chmod 600 ~/.access-guild/admin-secret
```

The admin secret makes pairing codes and signs session tokens. Keep your copy only on a trusted machine. `pnpm factory pair create`, `agents` and `agents revoke` read it from `~/.access-guild/admin-secret` (or `--admin-secret-file`). The factory never sends it to Vercel for you.

From `apps/github`, add the production variables. The secrets come from files, so no value is in your shell history.

```sh
printf '%s' '<App ID>' | vercel env add GITHUB_APP_ID production
vercel env add GITHUB_APP_PRIVATE_KEY production --sensitive < ~/.access-guild/github-app.pem
vercel env add GITHUB_WEBHOOK_SECRET production --sensitive < ~/.access-guild/github-webhook-secret
printf '%s' '<owner>/*' | vercel env add GITHUB_ALLOWED_REPOSITORIES production
printf '%s' 'review' | vercel env add BOARD_REVIEW_CHANNEL production
vercel env add CRON_SECRET production --sensitive < ~/.access-guild/cron-secret
vercel env add AGENT_ADMIN_SECRET production --sensitive < ~/.access-guild/admin-secret
printf '%s' 'vercel:project:<project id>:production+reviewer' | vercel env add BOARD_REVIEWER_ACTOR production
```

| Variable                      | Value                                                  |
| ----------------------------- | ------------------------------------------------------ |
| `GITHUB_APP_ID`               | the App ID                                             |
| `GITHUB_APP_PRIVATE_KEY`      | secret: the App's PEM private key                      |
| `GITHUB_WEBHOOK_SECRET`       | secret: the App's webhook secret                       |
| `GITHUB_ALLOWED_REPOSITORIES` | `owner/name` or `owner/*`, comma separated (see below) |
| `BOARD_REVIEW_CHANNEL`        | `review`                                               |
| `CRON_SECRET`                 | secret: 16+ random letters and digits                  |
| `BOARD_REVIEWER_ACTOR`        | `vercel:project:<project id>:production+reviewer`      |
| `AGENT_ADMIN_SECRET`          | secret: 32+ random characters (your `admin-secret`)    |

Optional variables:

| Variable                       | Value                                                                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOARD_NAME`                   | a named team board instead of the default one (it must exist)                                                                                |
| `BOARD_PRODUCER_PROFILE`       | the profile the bridge creates tasks as, default `github-bridge`. Do not change it once tasks exist: a profile can cancel only its own tasks |
| `GITHUB_API_URL`               | the GitHub API base, default `https://api.github.com`                                                                                        |
| `BOARD_PUBLICATION_WATCHER`    | `paused` only for `publication-verify --recovery`                                                                                            |
| `BOARD_AGENT_REGISTRY_CHANNEL` | the private channel of the agent registry, default `agents`                                                                                  |
| `REVIEWER_ACCESS_KEY`          | legacy: the shared reviewer access key, for machines not paired yet (`setup --legacy-key`). Remove it once every machine is paired           |

A deployment keeps the values it was built with. Redeploy after you change a variable.

`owner/*` enables every repository of that account. The App installation decides which ones: with **All repositories**, every repository of the account is reviewed; with **Only select repositories**, only those you select. Archived repositories are skipped. Example: `access-time/*, partner/one-repo`.

### Narrow Board access

Only the bridge must write the review channel:

```sh
npx @vercel/board@0.54.0 grants create --project <project name> \
  --environment production --can 'review=read,post,label'
npx @vercel/board@0.54.0 grants explain review
```

Also close `review` to other projects. The default grant lets every project post, previews too.

The agent registry channel (`agents`, or your `BOARD_AGENT_REGISTRY_CHANNEL`) must be closed to every other principal. Only the bridge may write it. You may read it:

```sh
npx @vercel/board@0.54.0 grants create --project <project name> \
  --environment production --can 'agents=read,post,label'
npx @vercel/board@0.54.0 grants create --user <your Vercel email> --can 'agents=read'
npx @vercel/board@0.54.0 grants create --everyone --can 'agents=none'
npx @vercel/board@0.54.0 grants explain agents
```

Check: `grants explain agents` shows that only the bridge's production deployments may post, and that you may only read. The bridge trusts only registry records that its own `registry` actor wrote, but an open channel shows the machine names and keys to others.

### Redeploy and register the watcher

1. Redeploy production, so the bridge reads the variables. In the dashboard: **Deployments → ⋯ → Redeploy**. With the CLI and no Git integration: `vercel deploy --prod`.
2. Register the publication watcher. Do this after the first deploy with variables, and again when the watcher set changes:

   ```sh
   curl -X POST https://<production domain>/api/board/watchers
   ```

Check:

- `vercel crons list` shows `/api/github/reconcile` and `/api/github/publication-recovery`, every five minutes.
- A reconcile run passes. `owner/*` entries report `listed` with the number of repositories:

  ```sh
  pnpm factory bridge-reconcile --url https://<production domain>/api/github/reconcile \
    --cron-secret-file ~/.access-guild/cron-secret
  ```

## Step 5: Run the setup wizard

From the root of the checkout:

```sh
pnpm factory setup
```

The wizard does these steps. It skips the steps that are done and asks only for what it cannot find, so you can run it again at any time.

| #   | Step              | What it does                                                                                                                                                      |
| --- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Prerequisites     | Checks Node 24 (not 24.5) and a running Docker with Compose v2.                                                                                                   |
| 2   | Local credentials | Makes the reviewer's credentials in `.state/` (`bootstrap`).                                                                                                      |
| 3   | Model endpoint    | Asks for the URL and the key file. Checks that the endpoint refuses no key and accepts the key, then copies the key.                                              |
| 4   | Bridge            | Asks for the production domain. Reads the project id from `apps/github/.vercel/project.json`, or asks.                                                            |
| 5   | Pair this machine | Asks for a machine name and a pairing code, makes this machine's agent key and pairs it. Then proves a session through the Board gateway with one read-only call. |
| 6   | Start             | Starts the reviewer (`up`) and waits until it is ready.                                                                                                           |
| 7   | Prove             | Offers `verify`: one real model turn and the runtime checks.                                                                                                      |

### Pair a machine

Each machine that runs a reviewer pairs its own key with the bridge. The private key stays in `<state dir>/reviewer/agent-key` (mode 0400). The bridge keeps only the public key, in the agent registry.

1. On a trusted machine that has `~/.access-guild/admin-secret`, make a pairing code:

   ```sh
   pnpm factory pair create --name <machine> --agents reviewer
   ```

   The code is valid for 10 minutes and works once. It is the only secret the factory prints.

2. On the new machine, run `pnpm factory setup --name <machine>`. At step 5, type the code. Do not give it with `--pairing-code` on a shared machine: the shell history keeps it.
3. The wizard prints `✓ Paired <machine> as reviewer (key <fingerprint>)`.

When the trusted machine is the reviewer machine, the wizard makes the code itself from `~/.access-guild/admin-secret`, and asks only for the name.

Check: `pnpm factory agents` lists the machine as `active`. After the reviewer runs, `LAST SEEN` shows its last session.

Manage the registry from the trusted machine:

- `pnpm factory agents` lists every machine, its roles, key fingerprint and status.
- `pnpm factory agents revoke <machine>` ends its keys. Its session token stops working within 15 minutes.
- `pnpm factory pair rotate` on a paired machine replaces its key. The old key signs the new one. Then restart the reviewer: `pnpm factory down && pnpm factory up`.
- A new `AGENT_ADMIN_SECRET` (and a redeploy) ends every pairing code and session token. Paired keys stay valid.

The legacy shared key still works while the bridge has `REVIEWER_ACCESS_KEY`: `pnpm factory setup --legacy-key` makes it and shows the command that stores it on the bridge. A machine that has only the legacy key keeps using it until you pair it.

Every answer is also a flag: `--endpoint-url`, `--key-file`, `--bridge-url`, `--project-id`, `--name`, `--pairing-code`, `--admin-secret-file`, `--legacy-key`, `--verify` and `--no-verify`. A flag with a new value changes that step. Without a terminal, the wizard asks nothing: a missing answer names its flag.

The wizard never prints a secret. The `verify` step proves that:

- the model endpoint and the reviewer refuse missing or bad keys;
- one real, authenticated Eve turn works through the model endpoint;
- the container is hardened, and no secret is in the image, the logs or the reviewer's environment.

Check: the wizard ends with "Setup done". The reviewer log shows `[board-worker] Board identity <project principal>+reviewer through the Board gateway; … (paired machine <machine>)`.

Then prove the review analysis with the real model. It needs no GitHub access:

```sh
pnpm factory verify --review --evidence docs/evidence/<run name>
```

Check: the fixture reviews come back with the expected verdicts (FAIL, INCOMPLETE, and the Spec cases).

## Step 6: Prove the hosted path

Run these in order. Each one adds to the one before. Keep `--evidence` on each run. `journey-verify` reads that evidence.

| #   | Command                               | Proves                                                                       | Status  |
| --- | ------------------------------------- | ---------------------------------------------------------------------------- | ------- |
| 1   | `bridge-verify` (reviewer stopped)    | signed intake, refused unsigned and tampered deliveries, no duplicates       | not run |
| 2   | `bridge-verify --repository-access`   | the paired machine gets a read-only token for the task's repository only     | not run |
| 3   | `bridge-verify --missed-pr`           | the cron job admits a PR whose webhook was missed                            | not run |
| 4   | `publication-verify`                  | a completed review is published once (APPROVE for PASS); forged ones are not | not run |
| 5   | `publication-verify --recovery`       | the cron job publishes a completion whose wake-up was missed                 | not run |
| 6   | `verify --restart --provider-failure` | the reviewer starts clean after restarts; a model failure is visible         | not run |
| 7   | `board-verify`                        | the reviewer's Board lifecycle on the hosted Board                           | not run |
| 8   | `journey-verify`                      | the full path, GitHub to Board to reviewer to GitHub                         | not run |
| 9   | agent pairing (manual, below)         | pairing, a reused code, revocation and rotation on the deployed bridge       | not run |

Agent pairing on the deployed bridge has no `*-verify` command yet. Prove it by hand after the bridge is deployed with `AGENT_ADMIN_SECRET` and the registry grants:

1. `pnpm factory pair create --name <machine> --agents reviewer`, then `pnpm factory setup --name <machine>` with that code. Check the `✓ Paired` line.
2. Pair again with the same code. Check that the bridge refuses it as `already_used`. This proves the hosted `duplicate_id` behaviour.
3. `pnpm factory agents`. Check the machine is `active`, and `LAST SEEN` is set after the reviewer ran.
4. `pnpm factory pair rotate`, then `down` and `up`. Check that the reviewer log names the machine, and `agents` shows the old key as `rotated`.
5. `pnpm factory agents revoke <machine>`. Check that the reviewer stops within 15 minutes with a "revoked" message, and pair it again.

`pnpm factory --help` gives the options of each command.

## Step 7: First real review

1. Open a non-draft PR in an enabled repository.
2. On Board, see the review task in the `review` channel. The bridge is its owner.
3. In the reviewer log, see the claim, the review and the completion.
4. On the PR, see 👀 while the reviewer works, then one review on the reviewed commit: an approval for a PASS, a comment otherwise. 👀 changes to 👍 (PASS), 👎 (FAIL) or 😕 (INCOMPLETE).
5. On the task, see the `publication=published` label.

If a review fails, close and reopen the PR to retry it. Nothing else retries it. A new commit on the PR gets a new review and supersedes the old task.

## When something goes wrong

- **See the review channel:** `pnpm factory board` (open tasks), `board read` (threads and labels), `board tail` (live events). When `review` is closed to everyone but the bridge, give yourself read access first: `npx @vercel/board@0.54.0 grants create --user <your Vercel email> --can 'review=read'`.
- **A PR has no review task:** run `pnpm factory bridge-reconcile` (Step 4). It admits every eligible open PR that has no task, and duplicates nothing.
- **A review was not published:** recover now instead of waiting for the five-minute schedule:

  ```sh
  curl -X POST -H "Authorization: Bearer $(cat ~/.access-guild/cron-secret)" \
    https://<production domain>/api/github/publication-recovery
  ```

  A `failed` delivery is never retried on schedule. Its `publication` record names the cause (`permission`, `config`, `github` or `unavailable`). Fix the cause, then add `?task=<task id>&redeliver=1` to the same request. This does not reopen the task or run the review again.
- **The reviewer stopped claiming work:** a configuration or login failure stops the worker. Its log names the fix. Fix it, then run `pnpm factory up`.
- **The bridge refuses this machine's key** (`unknown_key`, `key_revoked`): the key was revoked, rotated or replaced. Make a new pairing code and run `pnpm factory setup --name <machine>` again.

## Known gaps

- **Nothing has run on hosted services yet.** All proof so far is local: unit tests and rehearsals with a local Board and a GitHub double.
- **Unconfirmed Vercel behaviour:**
  - the watcher wake-up through Deployment Protection;
  - whether hosted `task.completed` events name the completing actor;
  - the hosted `duplicate_id` behaviour;
  - whether the plan allows the 300 s publication recovery function.
- **Agent pairing rate limit is per function instance.** The pair and session routes count attempts in each running instance only, so the limit is best-effort.
