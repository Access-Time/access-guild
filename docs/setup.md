# Set up the factory

This guide takes you from nothing to a working PR reviewer. Do the steps in order. Each step ends with a check. Do not go to the next step until the check passes.

Steps 2–4 are one-time manual steps outside this repository: the model API, the GitHub App and the bridge's Vercel project. Step 5 is one command, `pnpm factory setup`, which does the local setup and starts the agents.

This guide gives the order, the checks and what is proven. `pnpm factory --help` lists every command and its options.

> [!TIP]
> To set up with a coding agent, open it in this repository and give it this prompt:
>
> ```text
> Guide me through docs/setup.md one step at a time. Read the step, explain what it does and why,
> and give me the commands to run. Wait until I tell you the result, then help me with its check.
> Do not go to the next step until the check passes. Ask before you run any command yourself.
> Never read, print or ask me to paste a secret, key, token or pairing code.
> ```

## What you set up

```mermaid
flowchart LR
    ME[model API<br/>provider login]
    subgraph Host["Your machine (Docker)"]
        R[reviewer<br/>Eve agent]
    end
    subgraph Vercel
        B[bridge]
        BD[(Board)]
    end
    GH[GitHub App<br/>enabled repositories]
    R -- URL + client key --> ME
    R -- session token<br/>(paired agent key) --> B
    B -- OIDC --> BD
    GH -- signed webhook --> B
    B -- review, reactions --> GH
```

| Part       | Where               | Holds                                                            |
| ---------- | ------------------- | ---------------------------------------------------------------- |
| model API  | outside the factory | the provider login, the client key it issued                     |
| reviewer   | your machine        | repository caches, the model client key, its own agent key       |
| bridge     | Vercel project      | GitHub App key, webhook secret, agent admin secret, Board access |
| Board      | Vercel team         | review tasks, reports, publication records, the agent registry   |
| GitHub App | GitHub owner        | the permissions on the enabled repositories                      |

## Before you start

You need:

- A Vercel team with Board. Hobby is for personal, non-commercial use only, so use Pro or Enterprise for an organization's repositories.
- Owner or admin rights on the GitHub user or organization that owns the repositories to review.
- A running OpenAI-compatible model API, and a file with the client key it issued for this machine. The reviewer and the explainer share it.
- Docker with Compose v2, Node 24 and pnpm 10.

Optional:

- The Vercel CLI, with `vercel login` done. This guide uses it for the bridge setup, but the Vercel dashboard can do every step. Reading Board with the Board CLI needs your Vercel login. The factory never changes your Vercel project: it only prints the commands for you to run.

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

## Step 2: Get the model API URL and key

The model API runs outside the factory. It holds the provider login. The factory needs only two things from it:

- its base URL;
- a file with the client key it issued for the reviewer.

Choose the URL form:

| Where the model API runs | URL form                                |
| ------------------------ | --------------------------------------- |
| another host             | `https://<host>/v1`                     |
| this machine             | `http://host.docker.internal:<port>/v1` |

The factory refuses plain `http://` for every other host. This keeps the key off a real network in clear text.

For a model API on this machine, publish its port on the host. On Linux, it must listen on an address the Docker bridge reaches, not only on `127.0.0.1`.

Check: from your machine, `curl -s -o /dev/null -w '%{http_code}\n' <base URL>/models` prints `401`. The model API is up and wants a key. For `host.docker.internal`, use `localhost` in this check. Step 5 checks the key too.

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
   | Webhook → Active                  | **off for now**. You turn it on at the end of Step 4.          |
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

- **Dashboard:** **Add New → Project**, import the repository, and choose your team.
- **CLI:** `cd apps/bridge && vercel link`, then answer "Link to existing project?" with No.

Use these settings:

| Setting                                       | Value               |
| --------------------------------------------- | ------------------- |
| Root Directory                                | `apps/bridge`       |
| Framework Preset                              | Other               |
| Include files outside the root directory      | On                  |
| Node.js Version                               | 24.x                |
| Deployment Protection → Vercel Authentication | Standard Protection |

Leave Build and Output Settings as they are: `apps/bridge/vercel.json` sets them. Standard Protection keeps the production domain public, which GitHub needs, and protects previews.

With the dashboard, the first deploy runs without variables. The bridge then answers every request with an error until you set the variables below. This is expected.

Write down:

- the **project id** (`prj_…`), from **Settings → General**, or from `apps/bridge/.vercel/project.json` after `vercel link`;
- the **production domain**, for example `https://<project>.vercel.app`, from **Settings → Domains**.

The bridge's Board principal is `vercel:project:<project id>:production`.

Link this checkout to the project, so that `vercel env` commands and Step 5 find it:

```sh
cd apps/bridge
vercel link --scope <team> --project <project name> --yes
```

### Set the variables

Make the agent admin secret:

```sh
openssl rand -hex 32 | tr -d '\n' > ~/.access-guild/admin-secret && chmod 600 ~/.access-guild/admin-secret
```

The admin secret makes pairing codes and signs session tokens. Keep your copy only on a trusted machine. `pnpm factory pair create`, `agents` and `agents revoke` read it from `~/.access-guild/admin-secret` (or `--admin-secret-file`). The factory never sends it to Vercel for you.

From `apps/bridge`, add the production variables. The secrets come from files, so no value is in your shell history.

```sh
printf '%s' '<App ID>' | vercel env add GITHUB_APP_ID production
vercel env add GITHUB_APP_PRIVATE_KEY production --sensitive < ~/.access-guild/github-app.pem
vercel env add GITHUB_WEBHOOK_SECRET production --sensitive < ~/.access-guild/github-webhook-secret
printf '%s' '<owner>/*' | vercel env add GITHUB_ALLOWED_REPOSITORIES production
printf '%s' 'review' | vercel env add BOARD_CHANNEL production
vercel env add AGENT_ADMIN_SECRET production --sensitive < ~/.access-guild/admin-secret
printf '%s' 'vercel:project:<project id>:production+reviewer' | vercel env add BOARD_REVIEWER_ACTOR production
printf '%s' 'vercel:project:<project id>:production+explainer' | vercel env add BOARD_EXPLAINER_ACTOR production
```

| Variable                      | Value                                                  |
| ----------------------------- | ------------------------------------------------------ |
| `GITHUB_APP_ID`               | the App ID                                             |
| `GITHUB_APP_PRIVATE_KEY`      | secret: the App's PEM private key                      |
| `GITHUB_WEBHOOK_SECRET`       | secret: the App's webhook secret                       |
| `GITHUB_ALLOWED_REPOSITORIES` | `owner/name` or `owner/*`, comma separated (see below) |
| `BOARD_CHANNEL`               | `review`                                               |
| `BOARD_REVIEWER_ACTOR`        | `vercel:project:<project id>:production+reviewer`      |
| `BOARD_EXPLAINER_ACTOR`       | `vercel:project:<project id>:production+explainer`     |
| `AGENT_ADMIN_SECRET`          | secret: 32+ random characters (your `admin-secret`)    |

Without `BOARD_EXPLAINER_ACTOR`, the bridge records each walkthrough as `failed` with cause `config`. Reviews still publish.

Optional variables:

| Variable                       | Value                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `BOARD_NAME`                   | a named team board instead of the default one (it must exist)                                                                         |
| `BOARD_PRODUCER_PROFILE`       | the profile the bridge creates tasks as, default `bridge`. Do not change it once tasks exist: a profile can cancel only its own tasks |
| `GITHUB_API_URL`               | the GitHub API base, default `https://api.github.com`                                                                                 |
| `BOARD_AGENT_REGISTRY_CHANNEL` | the private channel of the agent registry, default `agents`                                                                           |

A deployment keeps the values it was built with. Redeploy after you change a variable.

`owner/*` enables every repository of that account. The App installation decides which ones: with **All repositories**, every repository of the account is reviewed; with **Only select repositories**, only those you select. Archived repositories are skipped. Example: `access-time/*, partner/one-repo`.

### Narrow Board access

Only the bridge must write the review channel:

```sh
npx @vercel/board@0.54.0 grants create --project <project name> \
  --environment production --can 'review=read,post,label'
npx @vercel/board@0.54.0 grants explain review
```

Also close `review` to every other principal. The default grant lets every project post, previews too:

```sh
npx @vercel/board@0.54.0 grants create --everyone --can 'review=none'
npx @vercel/board@0.54.0 grants explain review
```

Check: `grants explain review` shows that only the bridge's production deployments may post. To read the channel yourself, see [When something goes wrong](#when-something-goes-wrong).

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
2. Register the publication watcher. Do this after the first deploy with variables, and again when the watcher set or its tail changes. The watcher now follows the whole review channel, not only `kind=review` tasks, so register it again after you deploy the explainer change:

   ```sh
   curl -X POST https://<production domain>/api/board/watchers
   ```

The bridge has no cron jobs. It acts only on events: GitHub's webhook deliveries and Board's wake-ups.

### Turn the GitHub webhook on

Turn the webhook on last, when the bridge has its variables. Before that, every delivery fails.

In the GitHub App, open **General**:

1. Turn **Webhook → Active** on.
2. Set the webhook URL to `https://<production domain>/api/github/webhook`. Use the production domain, never a per-deployment URL: Standard Protection protects those, and GitHub cannot log in. Check that the secret is still there.
3. Under **Permissions & events → Subscribe to events**, tick **Pull request**.
4. Save.

Check: in the GitHub App, **Advanced → Recent deliveries** shows no failed delivery. If GitHub sent a `ping`, the bridge answered it with 200.

## Step 5: Run the setup wizard

From the root of the checkout:

```sh
pnpm factory setup
```

The wizard does these steps. It skips the steps that are done and asks only for what it cannot find, so you can run it again at any time.

| #   | Step              | What it does                                                                                                                                                       |
| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Prerequisites     | Checks Node 24 (not 24.5) and a running Docker with Compose v2.                                                                                                    |
| 2   | Local credentials | Makes the agents' credentials in `.state/` (`bootstrap`), one Eve key for each agent.                                                                              |
| 3   | Model API         | Asks for the URL and the key file. Checks that the model API refuses no key and accepts the key, then copies the key.                                              |
| 4   | Bridge            | Asks for the production domain. Reads the project id from `apps/bridge/.vercel/project.json`, or asks.                                                             |
| 5   | Pair this machine | Asks for a machine name and a pairing code, makes this machine's agent key and pairs it. Then proves a session through the Board gateway with one read-only call.  |
| 6   | Start             | Starts the reviewer and the explainer (`up`) and waits until they are ready. After it pairs a new key, it recreates the containers so the agents read the new key. |
| 7   | Prove             | Offers `verify`: checks of this machine's setup and one real model turn.                                                                                           |

### Pair a machine

Each machine that runs agents pairs one key with the bridge, for all its roles. The private key stays in `<state dir>/agent-key` (mode 0400). The bridge keeps only the public key, in the agent registry.

1. On a trusted machine that has `~/.access-guild/admin-secret`, make a pairing code:

   ```sh
   pnpm factory pair create --name <machine> --agents reviewer,explainer
   ```

   The code is valid for 10 minutes and works once. It is the only secret the factory prints.

2. On the new machine, run `pnpm factory setup --name <machine>`. At step 5, type the code. Do not give it with `--pairing-code` on a shared machine: the shell history keeps it.
3. The wizard prints `✓ Paired <machine> as reviewer, explainer (key <fingerprint>)`. A machine paired only as `reviewer` gets no explain tasks.

When the trusted machine is the reviewer machine, the wizard makes the code itself from `~/.access-guild/admin-secret`, and asks only for the name.

Check: `pnpm factory agents` lists the machine as `active`. After the reviewer runs, `LAST SEEN` shows its last session.

Manage the registry from the trusted machine:

- `pnpm factory agents` lists every machine, its roles, key fingerprint and status.
- `pnpm factory agents revoke <machine>` ends its keys. Its session token stops working within 15 minutes.
- `pnpm factory pair rotate` on a paired machine replaces its key. The old key signs the new one. Then restart the agents: `pnpm factory down && pnpm factory up`.
- A new `AGENT_ADMIN_SECRET` (and a redeploy) ends every pairing code and session token. Paired keys stay valid.

Every answer is also a flag: `--model-api-url`, `--key-file`, `--bridge-url`, `--project-id`, `--name`, `--pairing-code`, `--admin-secret-file`, `--verify` and `--no-verify`. A flag with a new value changes that step. Without a terminal, the wizard asks nothing: a missing answer names its flag.

The wizard never prints a secret. The `verify` step checks this machine's setup for each agent:

- the running image was built for the selected model;
- the agent's lifecycle is not blocked;
- the model API refuses a missing or malformed key, and serves the selected model to this machine's key;
- one real, authenticated Eve turn works through the model API.

`verify` does not check the code itself. Unit tests check the image's build context, and CI checks the container hardening in `compose.yaml`. The planned integration and end-to-end suite (issue #29) will check the runtime behavior, such as a clean start after a restart.

Check: the wizard ends with "Setup done". The reviewer log shows `[board-worker] Board identity <project principal>+reviewer through the Board gateway; … (paired machine <machine>)`. The explainer log shows the same line with `+explainer`.

Optional settings in the state dir's settings: `EXPLAINER_MODEL` (default: the reviewer's default model), `EXPLAINER_PORT` (default `3003`) and `EXPLAIN_DEADLINE_MINUTES` (default `10`).

## Step 6: Prove pairing

The factory has no command that tests the hosted path (GitHub, the bridge and Board). Step 7 proves it with a real review. Automated integration and end-to-end tests are planned (issue #29).

Prove agent pairing on the deployed bridge by hand. Do this after the bridge is deployed with `AGENT_ADMIN_SECRET` and the registry grants:

1. `pnpm factory pair create --name <machine> --agents reviewer,explainer`, then `pnpm factory setup --name <machine>` with that code. Check the `✓ Paired` line.
2. Pair again with the same code. Check that the bridge refuses it as `already_used`. This proves the hosted `duplicate_id` behavior.
3. `pnpm factory agents`. Check the machine is `active`, and `LAST SEEN` is set after the reviewer ran.
4. `pnpm factory pair rotate`, then `down` and `up`. Check that the reviewer log names the machine, and `agents` shows the old key as `rotated`.
5. `pnpm factory agents revoke <machine>`. Check that the reviewer stops within 15 minutes with a "revoked" message, and pair it again.

`pnpm factory --help` gives every option of each command.

## Step 7: First real review

1. Open a non-draft PR in an enabled repository.
2. On Board, see the review task in the `review` channel. Its producer is the bridge (`<principal>+bridge`).
3. In the reviewer log, see the claim, the review and the completion.
4. On the PR, see 👀 while the reviewer works, then one review on the reviewed commit: an approval for a PASS, a comment otherwise. 👀 changes to 👍 (PASS), 👎 (FAIL) or 😕 (INCOMPLETE).
5. On the task, see the `publication=published` label.
6. On Board, see the explain task (`kind=explain`) next to the review task. On the PR, see one walkthrough comment from the explainer. It does not wait for the review. A new head updates the same comment.

When a new commit gets its review, the bridge dismisses its own earlier approvals on the PR. The PR then shows only the latest verdict as an approval. A person's approval is never dismissed.

If a review or a walkthrough fails, close and reopen the PR to retry it. Only the kind that failed is retried. Nothing else retries it. A new commit on the PR gets a new review and supersedes the old task.

## Update the agents

Pause the agents before an update. The pause is kept across restarts and reboots, so the new version can be checked before it takes real work.

1. Run `pnpm factory pause`. Each agent finishes the task it holds, then claims nothing more. `--now` releases the held task at once, so another machine can claim it. `--now` also works while an earlier pause still waits for its task. If an agent runs an image from before pause support, `pause` says so and fails: that agent still claims work until `up` replaces it. `pause` also fails, and names the last state it saw, when an agent stops or does not report the pause within `--wait`. The pause is kept.
2. Update the checkout, then run `pnpm factory up`. The new version starts and stays paused. It runs its startup checks when you resume it. `up` reports each agent and fails if any agent is not ready.
3. Run `pnpm factory verify`. It makes real Eve turns while the agents take no Board work.
4. Run `pnpm factory resume`. Each agent runs its startup checks again, then claims work. An agent that still finishes its held task resumes when the task is done.

`pnpm factory status` shows each agent's state: `starting`, `running`, `paused`, `draining`, `blocked` (with the reasons), or `off` (no work configured). An agent that cannot read its intent file stays paused and names the problem.

## When something goes wrong

- **See the review channel:** use the Board CLI in `apps/bridge`, which is linked to the bridge's Vercel project: `npx @vercel/board@0.54.0 read review` (threads and labels), `tail review` (live events) and `tasks --json` (open tasks in all channels). Board shows a channel you cannot read as empty, not as refused. When `review` is closed to everyone but the bridge, give yourself read access first: `npx @vercel/board@0.54.0 grants create --user <your Vercel email> --can 'review=read'`.
- **A PR has no review task:** the bridge missed or refused the delivery, for example while it or Board was down. The bridge does not check for missed deliveries itself. Do one of these:
  1. In the GitHub App's settings, open **Advanced → Recent deliveries**, find the failed `pull_request` delivery and click **Redeliver**.
  2. Push a new commit to the PR.
- **A review was not published:** read the task's `publication` label and its last publication record (`npx @vercel/board@0.54.0 read review` in `apps/bridge`).
  - `pending` with cause `unavailable`: GitHub did not answer. Board runs the watcher again after a wait. A publication gets at most five delivery attempts in all. After the fifth, the record is `failed`.
  - `pending` with no cause: a delivery attempt started and was interrupted, for example when the function timed out. The next run treats an attempt older than two minutes as interrupted. It first looks on GitHub for a review it already posted, so it never posts a second one.
  - `failed` or `withheld`: the record names the cause (`permission`, `config`, `github`, `unavailable`, `authority`, `report` or `stale`). Nothing delivers it again. There is no manual redelivery yet. Fix the cause, then push a new commit to the PR to get a new review.
  - No publication record: the completion's wake-up never reached the bridge, for example because the watcher was not registered. Register it (Step 4), then push a new commit to the PR.
- **The reviewer stopped claiming work:** a configuration or login failure stops the worker. Its log names the fix. If the bridge refuses or revoked this machine's agent key, pair this machine again with `pnpm factory setup`. For any other failure, fix it, then run `pnpm factory resume`.
- **An agent is blocked:** `pnpm factory up`, `resume` and `status` name the failed startup check. If the agent cannot write its volume, the volume was made under another `FACTORY_UID`. Run `pnpm factory bootstrap` as the user it belongs to, or run `pnpm factory down` and remove the volume (`docker volume rm access-guild-factory_reviewer-repos`; it holds only repository caches). Then run `pnpm factory up` and `pnpm factory resume`.
- **An agent's volume grows:** each agent with a workspace sweeps its volume when it starts and then once a day. The sweep removes attempt records and snapshot pins older than 7 days, then runs `git gc` on each repository cache. Look for `workspace sweep:` lines in the agent's log. A failed sweep is logged, and the agent keeps working.
- **An agent does not claim work after a restart:** it may be paused. `pnpm factory status` shows it; `pnpm factory resume` ends the pause.
- **The bridge refuses this machine's key** (`unknown_key`, `key_revoked`): the key was revoked, rotated or replaced. Make a new pairing code and pair this machine again with `pnpm factory setup --name <machine>`. Setup recreates the agents so they read the new key.

## Known gaps

- **Nothing has run on hosted services yet.** All proof so far is local: unit tests per part. Integration and end-to-end suites are planned (issue #29).
- **Unconfirmed Vercel behaviour:**
  - the watcher wake-up through Deployment Protection;
  - whether hosted `task.completed` events name the completing actor;
  - the hosted `duplicate_id` behavior.
- **Agent pairing rate limit is per function instance.** The pair and session routes count attempts in each running instance only, so the limit is best-effort.
