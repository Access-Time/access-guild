# Set up the factory

This guide takes you from nothing to a working PR reviewer and explainer. Do the steps in order. Each step ends with a check. Do not go to the next step until the check passes.

Steps 2–5 are one-time steps outside the agent machines: the model API, the GitHub App, the hub and the machine keys. Step 6 is one command, `pnpm factory setup`, which does the local setup and starts the agents.

This guide gives the order, the checks and what is proven. `pnpm factory --help` lists every command and its options.

> [!TIP]
> To set up with a coding agent, open it in this repository and give it this prompt:
>
> ```text
> Guide me through docs/setup.md one step at a time. Read the step, explain what it does and why,
> and give me the commands to run. Wait until I tell you the result, then help me with its check.
> Do not go to the next step until the check passes. Ask before you run any command yourself.
> Never read, print or ask me to paste a secret, key, token or machine key.
> ```

## What you set up

```mermaid
flowchart LR
    ME[model API<br/>provider login]
    subgraph Host["Your machine (Docker)"]
        R[reviewer<br/>Eve agent]
        E[explainer<br/>Eve agent]
    end
    subgraph Convex
        H[hub functions]
        BD[(Board)]
    end
    GH[GitHub App<br/>enabled repositories]
    R -- URL + client key --> ME
    E -- URL + client key --> ME
    R -- reviewer machine key --> H
    E -- explainer machine key --> H
    H --- BD
    GH -- signed webhook --> H
    H -- review, reactions, walkthrough --> GH
```

| Part       | Where               | Holds                                                                    |
| ---------- | ------------------- | ------------------------------------------------------------------------ |
| model API  | outside the factory | the provider login, the client key it issued                             |
| reviewer   | your machine        | repository caches, the model client key, its own machine key             |
| explainer  | your machine        | repository caches, the model client key, its own machine key             |
| hub        | Convex deployment   | GitHub App key and webhook secret (environment variables), Board         |
| Board      | the hub's tables    | tasks, task events, report files, publication status, the agent registry |
| GitHub App | GitHub owner        | the permissions on the enabled repositories                              |

## Before you start

You need:

- A Convex account. The hub uses no Convex Cloud-only feature.
- Owner or admin rights on the GitHub user or organization that owns the repositories to review.
- A running OpenAI-compatible model API, and a file with the client key it issued for this machine. The reviewer and the explainer share it.
- Docker with Compose v2, Node 24 and pnpm 10.

Check:

```sh
node -v          # v24.x
pnpm -v          # 10.x
docker compose version
```

Keep the private files of Steps 3 and 4 in one folder outside every repository:

```sh
mkdir -p ~/.access-guild && chmod 700 ~/.access-guild
```

## Step 1: Install

Use the checkout you will keep. Step 6 writes the agents' credentials into it (`.env` and `.state/`).

```sh
pnpm install
pnpm validate
```

Check: `pnpm validate` passes.

## Step 2: Get the model API URL and key

The model API runs outside the factory. It holds the provider login. The factory needs only two things from it:

- its base URL;
- a file with the client key it issued for this machine.

Choose the URL form:

| Where the model API runs | URL form                                |
| ------------------------ | --------------------------------------- |
| another host             | `https://<host>/v1`                     |
| this machine             | `http://host.docker.internal:<port>/v1` |

The factory refuses plain `http://` for every other host. This keeps the key off a real network in clear text.

For a model API on this machine, publish its port on the host. On Linux, it must listen on an address the Docker bridge network reaches, not only on `127.0.0.1`.

Check: from your machine, `curl -s -o /dev/null -w '%{http_code}\n' <base URL>/models` prints `401`. The model API is up and wants a key. For `host.docker.internal`, use `localhost` in this check. Step 6 checks the key too.

## Step 3: Make the GitHub App

1. Make a webhook secret:

   ```sh
   openssl rand -hex 32 | tr -d '\n' > ~/.access-guild/github-webhook-secret
   chmod 600 ~/.access-guild/github-webhook-secret
   ```

2. On the owner account, open **Settings → Developer settings → GitHub Apps → New GitHub App**. For an organization: `https://github.com/organizations/<org>/settings/apps/new`.

   | Setting                           | Value                                                                              |
   | --------------------------------- | ---------------------------------------------------------------------------------- |
   | GitHub App name                   | the name the reviews show, for example `Access Guild Reviewer`                     |
   | Homepage URL                      | any URL                                                                            |
   | Callback URL, Setup URL, OAuth    | empty; "Request user authorization" off                                            |
   | Webhook → Active                  | **off for now**. You turn it on at the end of Step 4.                              |
   | Webhook secret                    | the contents of `~/.access-guild/github-webhook-secret`                            |
   | Pull requests                     | Read and write (reviews, reactions and the walkthrough)                            |
   | Issues                            | Read-only (the Issue comment event)                                                |
   | Contents                          | Read-only                                                                          |
   | Metadata                          | Read-only (the write access check of the task command sender and of the PR author) |
   | Checks, Commit statuses           | Read-only (optional)                                                               |
   | Organization, account permissions | none                                                                               |
   | Where can this App be installed?  | Only on this account                                                               |

   GitHub shows **Subscribe to events** only while the webhook is active. You subscribe to **Pull request** and **Issue comment** in Step 4.

3. Click **Create GitHub App**. Write down the **App ID**. It is not secret.
4. Click **Generate a private key**, and move the downloaded file:

   ```sh
   mv ~/Downloads/<app name>.*.private-key.pem ~/.access-guild/github-app.pem
   chmod 600 ~/.access-guild/github-app.pem
   ```

5. Click **Install App**, choose the owner account, and choose the repositories. Start with **Only select repositories**. With `owner/*` in Step 4, the installation decides which repositories are reviewed, and you can add more later without a change to the hub.

Check: the App shows the installed repositories and the permissions above. You have the App ID, `~/.access-guild/github-app.pem` and `~/.access-guild/github-webhook-secret`.

## Step 4: Deploy the hub

The hub is the Convex project in `apps/hub`. You deploy it and set its environment variables from the operator CLI. The CLI runs the pinned Convex CLI with your deploy key. It never prints the key or a secret value.

### Make the Convex project and its deploy key

1. In the [Convex dashboard](https://dashboard.convex.dev), make a project for the hub.
2. Open the project's production deployment, then **Settings → URL & Deploy Key**. Write down:
   - the **deployment URL**, `https://<deployment>.convex.cloud`. The agents use it as `HUB_URL`.
   - the **HTTP actions URL**, `https://<deployment>.convex.site`. GitHub sends the webhook to it.
3. Generate a production deploy key, and save it in a file:

   ```sh
   pbpaste > ~/.access-guild/convex-deploy-key    # or paste it into the file with an editor
   chmod 600 ~/.access-guild/convex-deploy-key
   ```

The deploy key can change the whole deployment. Keep it only with the hub operator and, for automatic deploys, in a GitHub Actions secret (see [Deploy on push to master](#deploy-on-push-to-master)). Never give it to an agent machine.

### Deploy the functions

```sh
pnpm factory hub-deploy
```

`hub-deploy` reads `~/.access-guild/convex-deploy-key` (or `--deploy-key-file`). The key must have mode 600.

Check: the dashboard's **Functions** page lists the hub's modules, such as `board`, `agents` and `publisher`. **Schedules → Cron Jobs** lists "delete unused report files".

### Deploy on push to master

The `Deploy hub` workflow (`.github/workflows/deploy-hub.yml`) deploys the hub on each push to `master`. You can also start it by hand from the **Actions** tab. It runs the CI jobs first and deploys only when they pass. Only one deploy runs at a time.

1. In the repository on GitHub, open **Settings → Environments** and make an environment named `hub`.
2. Under **Deployment branches and tags**, allow only `master`.
3. Add an environment secret named `CONVEX_DEPLOY_KEY`. Its value is the production deploy key from the previous section.

The workflow gives the key only to its deploy step. It fails and names the secret when the secret is missing. The workflow does not set the hub's environment variables. Use `hub-env` for them.

### Preview deployments for pull requests

CI's `hub-preview` job deploys the hub to a Convex preview deployment for each pull request from a branch of this repository. The preview deployment is named after the branch. The job proves that the hub bundles and pushes. The `validate` job typechecks it, with `apps/hub/tsconfig.json`. GitHub gives no secrets to pull requests from forks, so the job does not run for them. Preview deployments need a Convex plan that has them.

1. In the Convex dashboard, open the project's **Settings → Deploy Keys** and generate a preview deploy key.
2. In the repository on GitHub, open **Settings → Secrets and variables → Actions** and add a repository secret named `CONVEX_PREVIEW_DEPLOY_KEY` with that key.

A preview deployment has no GitHub App variables, so it answers no webhooks. Convex deletes preview deployments after some days.

### Set the environment variables

```sh
pnpm factory hub-env --app-id <App ID> \
  --private-key-file ~/.access-guild/github-app.pem \
  --webhook-secret-file ~/.access-guild/github-webhook-secret \
  --allowed-repositories '<owner>/*'
```

Each value goes to the Convex CLI on standard input, never in its arguments.

| Variable                      | Value                                                           |
| ----------------------------- | --------------------------------------------------------------- |
| `GITHUB_APP_ID`               | the App ID                                                      |
| `GITHUB_APP_PRIVATE_KEY`      | secret: the App's PEM private key                               |
| `GITHUB_WEBHOOK_SECRET`       | secret: the App's webhook secret                                |
| `GITHUB_ALLOWED_REPOSITORIES` | `owner/name` or `owner/*` entries, comma separated              |
| `GITHUB_API_URL`              | optional (`--github-api-url`), default `https://api.github.com` |

A Convex function reads the variables when it runs, so no redeploy is needed after a change. A missing or invalid variable makes the webhook answer 500 with the variable's name, never its value. An agent call that needs it is refused with `hub-misconfigured`.

`owner/*` enables every repository of that account. The App installation decides which ones: with **All repositories**, every repository of the account is reviewed; with **Only select repositories**, only those you select. Example: `access-time/*, partner/one-repo`.

### Turn the GitHub webhook on

Turn the webhook on last, when the hub has its variables. Before that, every delivery fails.

In the GitHub App, open **General**:

1. Turn **Webhook → Active** on.
2. Set the webhook URL to `https://<deployment>.convex.site/github/webhook`. Check that the secret is still there.
3. Under **Permissions & events → Subscribe to events**, tick these two events:
   - **Pull request**: the hub reviews and explains each new PR head when the PR author has write access. For a PR from an author without write access, the hub posts one notice comment and admits nothing.
   - **Issue comment**: lets a person with write access comment a task command on a PR: `/review` for a review of the current head, `/explain` for a walkthrough of the current head. GitHub sends comments on the PR's **Conversation** tab as issue comments, because each PR is also an issue. The hub ignores comments on plain issues.
4. Save.

Check: in the GitHub App, **Advanced → Recent deliveries** shows no failed delivery. If GitHub sent a `ping`, the hub answered it with 200.

## Step 5: Make machine keys

Each agent on each machine needs its own machine key: one for each role the machine runs. A machine that runs the reviewer and the explainer needs two. A hub operator makes them in the Convex dashboard. No CLI or secret is needed on the operator's side.

1. In the dashboard, open **Functions → agents → makeMachineKey**, and run it with:

   ```json
   { "machine": "<machine>", "role": "reviewer" }
   ```

   The machine name is 1 to 40 lowercase letters, digits and inner hyphens.

2. The result shows the key (`agm_…`) once. The hub keeps only its hash. Give the key to the machine's operator through a private channel, and do not keep a copy.
3. Do the same for `"role": "explainer"` when the machine runs the explainer.

Check: **Functions → agents → listMachineKeys** lists each key as `active`, with its machine and role. After the agent runs, `seenAt` is set.

Manage machine keys from the dashboard:

- `listMachineKeys` lists every key: its `agent` id, machine, role, status, `createdAt` and `seenAt`. It never shows a key or a hash.
- `revokeMachineKey` with `{ "agent": "<agent id>" }` revokes one key. Only that agent stops, at its next call. The machine's other agents keep working. A task it holds goes back to `ready` at once and does not use its execution budget.
- To rotate a key, make a new one for the same machine and role, store it on the machine (`pnpm factory machine-key <role>`, then `pnpm factory up`), then revoke the old one. Both keys work until the revocation.

## Step 6: Run the setup wizard

From the root of the checkout:

```sh
pnpm factory setup
```

The wizard does these steps. It skips the steps that are done and asks only for what it cannot find, so you can run it again at any time.

| #   | Step              | What it does                                                                                                                                        |
| --- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Prerequisites     | Checks Node 24 and a running Docker with Compose v2.                                                                                                |
| 2   | Local credentials | Makes the agents' credentials in `.state/` (`bootstrap`): one Eve key for each agent, and an empty machine key file for each role.                  |
| 3   | Model API         | Asks for the URL and the key file. Checks that the model API refuses no key and accepts the key, then copies the key.                               |
| 4   | Hub               | Asks for the hub URL (`https://<deployment>.convex.cloud`) and stores it as `HUB_URL`.                                                              |
| 5   | Machine keys      | Asks, for each role, whether this machine runs it and, if so, its machine key. It reads the key without echo and checks it with the hub's `whoami`. |
| 6   | Start             | Starts the agents that have a machine key (`up`) and waits until they are ready.                                                                    |
| 7   | Prove             | Offers `verify`: checks of this machine's setup and one real model turn.                                                                            |

Each machine key is stored in `<state dir>/<role>/machine-key` (mode 0400), by an atomic replace. Only that role's container mounts it, as the `<role>_machine_key` secret. To store or change one key later, run `pnpm factory machine-key <role>`, type the key, then run `pnpm factory up`. When `HUB_URL` is set, `machine-key` first checks the key with the hub and that its role matches.

The answers that are not secret are also flags: `--model-api-url`, `--key-file`, `--hub-url`, `--verify` and `--no-verify`. A flag with a new value changes that step. The machine keys are never flags, so they never go into the shell history. Without a terminal, the wizard asks nothing: a missing answer names its flag.

The wizard never prints a secret. The `verify` step checks this machine's setup for each agent that has a machine key:

- the running image was built for the selected model;
- the agent's lifecycle is not blocked;
- the model API refuses a missing or malformed key, and serves the selected model to this machine's key;
- one real, authenticated Eve turn works through the model API.

`verify` does not check the hub path. `pnpm local-acceptance` proves it locally, and Step 7 proves it on the hosted hub.

Check: the wizard ends with "Setup done". The reviewer log shows `[board-worker] hub identity: machine <machine>, role reviewer; working review tasks`. The explainer log shows the same line with `role explainer; working explain tasks`.

Optional settings in the state dir's settings: `EXPLAINER_MODEL` (default: the reviewer's default model), `REVIEW_DEADLINE_MINUTES` (default `20`), `EXPLAIN_DEADLINE_MINUTES` (default `10`), `REVIEWER_CONTEXT_WINDOW_TOKENS` and `EXPLAINER_CONTEXT_WINDOW_TOKENS` (default `200000`). A deadline is 1 to 120 minutes. A context window is 16000 to 2000000 tokens. Keep it at or below the window of the model that the model API serves, or the model API refuses large requests. When you change a model, check its window. `pnpm factory up` applies a changed context window without a rebuild.

## Step 7: First real review and walkthrough

1. Open a non-draft PR in an enabled repository. You must have write access to it, or the hub admits no tasks for the PR.
2. In the Convex dashboard, open **Data → tasks**. See one `review` task and one `explain` task for the PR head.
3. In the reviewer log, see the claim, the review and the completion.
4. On the PR, see 👀 while the reviewer works, then one review on the reviewed commit: an approval for a PASS, a comment otherwise. 👀 changes to 👍 (PASS), 👎 (FAIL) or 😕 (INCOMPLETE).
5. On the review task, see `publication.status` `published`. In **Data → taskEvents**, filter by the task. See `created`, `claimed`, `attempt-started`, `attempt-ended`, `completed`, `publication-pending`, `delivery-started`, `delivery-ended` and `published`.
6. On the PR, see one walkthrough comment from the explainer. It does not wait for the review. A new head updates the same comment.

When a new commit gets its review, the hub dismisses its own earlier approvals on the PR. The PR then shows only the latest verdict as an approval. A person's approval is never dismissed.

If a review or a walkthrough fails on a PR whose author has write access, close and reopen the PR to retry it. Only the kind that failed is retried. Nothing else retries it. A new commit on the PR gets a new review and walkthrough, and supersedes the old tasks.

A PR from an author without write access gets no automatic tasks. Close and reopen retries nothing on it. A new commit only supersedes the old tasks. On any PR, a person with write access can comment a task command: `/review` for a review task, `/explain` for an explain task, each of the current head.

## Use your own hub for development

To prove a change with a real review, use your own Convex dev deployment and your own test GitHub App. You need no maintainer's deployment.

1. Make a test GitHub App as in Step 3, on an account you own, and install it on a test repository.
2. Start a dev deployment and push the hub's functions to it. Log in to Convex when it asks:

   ```sh
   pnpm --filter @access-guild/hub exec convex dev
   ```

   It keeps the functions in step with your edits. It writes `apps/hub/.env.local`, which git ignores. It may also rewrite `apps/hub/convex/_generated/`. Run `pnpm --filter @access-guild/hub codegen` before you commit.

3. Set the dev deployment's environment variables in its dashboard (**Settings → Environment Variables**), or with the Convex CLI, which reads each value from standard input:

   ```sh
   pnpm --filter @access-guild/hub exec convex env set GITHUB_APP_PRIVATE_KEY < ~/.access-guild/test-app.pem
   ```

4. Point the test App's webhook to the dev deployment's `https://<dev deployment>.convex.site/github/webhook`.
5. Make machine keys on the dev deployment (Step 5), and run `pnpm factory setup --hub-url https://<dev deployment>.convex.cloud` on your machine.
6. Do Step 7 on a PR in the test repository.

## Update the agents

Pause the agents before an update. The pause is kept across restarts and reboots, so the new version can be checked before it takes real work.

1. Run `pnpm factory pause`. Each agent finishes the task it holds, then claims nothing more. `--now` releases the held task at once, so another machine can claim it. The released attempt does not use the task's execution budget. `--now` also works while an earlier pause still waits for its task. If an agent runs an image from before pause support, `pause` says so and fails: that agent still claims work until `up` replaces it. `pause` also fails, and names the last state it saw, when an agent stops or does not report the pause within `--wait`. The pause is kept.
2. Update the checkout, then run `pnpm factory up`. The new version starts and stays paused. It runs its startup checks when you resume it. `up` reports each agent and fails if any agent is not ready.
3. Run `pnpm factory verify`. It makes real Eve turns while the agents take no Board work.
4. Run `pnpm factory resume`. Each agent runs its startup checks again, then claims work. An agent that still finishes its held task resumes when the task is done.

`pnpm factory status` shows each agent's state: `starting`, `running`, `paused`, `draining`, `blocked` (with the reasons), or `off` (no hub URL, or no machine key for that role). An agent that cannot read its intent file stays paused and names the problem.

To update the hub, merge to `master`, or run `pnpm factory hub-deploy` again. Tasks, events and machine keys stay.

## Cut over from the Vercel bridge

Do this once, when you move a factory that ran on the Vercel bridge and Vercel Board to the hub. Board starts empty. Nothing is copied from Vercel Board.

1. Run `pnpm factory pause` on each machine. Let the reviewer and the explainer drain until they hold no task.
2. Check that no publication is `pending` on Vercel Board.
3. Deploy the hub and set its environment variables (Step 4). Use the same GitHub App.
4. Point the GitHub App's webhook URL to `https://<deployment>.convex.site/github/webhook`.
5. List the tasks that are still `ready` on Vercel Board. Redeliver their webhook deliveries from the App's **Advanced → Recent deliveries**, or push to those PRs, so the hub admits them.
6. Make a machine key for each role on each machine (Step 5). On each machine, update the checkout and run `pnpm factory setup --hub-url https://<deployment>.convex.cloud`, or `pnpm factory machine-key <role>` for each role.
7. Run `pnpm factory up` and `pnpm factory resume` on each machine.
8. Open or push a PR, and check that both the review and the walkthrough reach it (Step 7).
9. Leave the Vercel Board data as a read-only archive. Remove the bridge's Vercel project only after the real run passes.

`pnpm factory setup` and `bootstrap` remove the retired settings from `.env`: `BRIDGE_URL`, `BOARD_CHANNEL` and `BOARD_TRUSTED_PRODUCER`. The old `.state/agent-key` stays on disk, unused. You can delete it. Retired with the bridge: `AGENT_ADMIN_SECRET`, `AGENT_KEY_FILE`, `BOARD_REVIEWER_ACTOR`, `BOARD_EXPLAINER_ACTOR`, `BOARD_NAME`, `BOARD_PRODUCER_PROFILE` and `BOARD_AGENT_REGISTRY_CHANNEL`, and the commands `board-setup`, `pair create`, `pair rotate`, `agents` and `agents revoke`. The machine key functions in the dashboard replace them. You can delete `~/.access-guild/admin-secret`.

## Debug with the Convex dashboard

The Convex dashboard of the hub's deployment shows everything the hub does. You need no other tool.

- **Data → tasks**: each task's kind, state, claim, execution budget, failure, result summary (verdict, merge confidence and finding counts for a review) and publication status.
- **Data → taskEvents**: the history of each task, in order. Filter by `task`. An `attempt-ended` event holds the attempt's outcome, cause and Eve session ids.
- **Data → publications**: one lock row for each delivery attempt, with its status and end time.
- **Data → agents**: the agent registry: machine, role, status and `seenAt`. Use `listMachineKeys` to read it without the hashes.
- **Files**: the report files. A task's `result.report` points to its file.
- **Logs**: each function call. The webhook logs one line for each delivery, with its delivery id, outcome and reason. Functions that take a machine key log only the machine name and role.
- **Schedules**: the scheduled functions that wait, such as lease expiry checks, delivery attempts and delivery guards, and the daily report clean-up.

## When something goes wrong

- **A PR has no task:** read the delivery's answer in the App's **Advanced → Recent deliveries** and the webhook's line in **Logs**.
  - `ignored` with the reason `author has no write access`: the hub gates the PR. This is expected for a PR from an author without write access. The PR has the hub's notice comment. A person with write access comments `/review` or `/explain` to start a task.
  - Otherwise the hub missed or refused the delivery. The hub does not look for missed deliveries itself. Do one of these:
    1. Fix the cause, find the failed `pull_request` delivery and click **Redeliver**. The hub admits only the kind that is missing.
    2. Push a new commit to the PR. This works only when the PR author has write access.
    3. Comment `/review` or `/explain` on the PR, as a person with write access.
- **A task command started nothing:** the webhook's line in **Logs** names the reason. A comment that is not only `/review` or `/explain` is not a task command. A command from a person without write access is ignored, with no reaction or reply. When a task of that kind and head is open, or the PR is closed, the hub replies on the PR with the reason.
- **The webhook answers 500 and names a variable:** set it with `pnpm factory hub-env` (Step 4).
- **A review or walkthrough was not published:** read the task's `publication` in **Data → tasks** and its last `delivery-ended` event.
  - `pending` with cause `unavailable`: GitHub did not answer. The next delivery attempt follows after 30 seconds, 2, 10 and 30 minutes. After the fifth, the status is `failed`.
  - `pending` with no cause: a delivery attempt is running, or its action crashed. Its delivery guard closes it 2 minutes after its planned start and schedules the next one. The publisher first looks on GitHub for a review it already posted, so it never posts a second one.
  - `failed` or `withheld`: the publication names the cause (`permission`, `config`, `refused`, `unavailable`, `authority`, `report` or `stale`). Nothing delivers it again. There is no manual redelivery yet. Fix the cause, then comment `/review` or `/explain` on the PR to get a manual task of the current head. When the PR author has write access, a new commit also works.
- **A task failed with `review-incomplete`:** its execution budget ran out. At the deadline the agent stops its attempt. The hub never lets a lease run past the task's deadline, so the lease ends at the deadline and the hub fails the task. A task also fails when its third counted attempt ends as transient. When the PR author has write access, close and reopen the PR to retry it. On any PR, a task command from a person with write access starts a new task of the current head. An explain task fails the same way, with no marker.
- **An agent is blocked with "the hub refused this machine's … machine key":** the key is unknown or was revoked, or it is another role's key. Make a new key for this machine and role (Step 5), run `pnpm factory machine-key <role>`, then `pnpm factory up` and `pnpm factory resume`.
- **An agent is `off`:** `HUB_URL` is not set, or the role has no machine key on this machine. Run `pnpm factory setup`, or `pnpm factory machine-key <role>`.
- **The agent logs "the hub did not answer who the … is":** the agent cannot reach `HUB_URL`. It tries again by itself and claims no work until the hub answers. Check the URL and the network.
- **An agent is blocked:** `pnpm factory up`, `resume` and `status` name the failed startup check. If the agent cannot write its volume, the volume was made under another `FACTORY_UID`. Run `pnpm factory bootstrap` as the user it belongs to, or run `pnpm factory down` and remove the volume (`docker volume rm access-guild-factory_reviewer-repos`; it holds only repository caches). Then run `pnpm factory up` and `pnpm factory resume`.
- **An agent's volume grows:** each agent with a workspace sweeps its volume when it starts and then once a day. The sweep removes attempt records and snapshot pins older than 7 days, then runs `git gc` on each repository cache. Look for `workspace sweep:` lines in the agent's log. A failed sweep is logged, and the agent keeps working.
- **An agent does not claim work after a restart:** it may be paused. `pnpm factory status` shows it; `pnpm factory resume` ends the pause.

## Known gaps

- **Nothing has run on a hosted hub yet.** The proof so far is local: the hub's functions in `convex-test`, the agents on the `BoardClient` fake, the composed rehearsal and `pnpm local-acceptance`. Step 7 on a real deployment is still to do.
- **The tests do not check the Convex runtime split.** `convex-test` runs every function in Node. A file without `"use node"` that imports a `node:` module passes the tests but fails on deploy. Review keeps that rule, and `pnpm local-acceptance` pushes the functions to a real local backend.
- **A refused grant during requirement reads is not a failure.** When the repository snapshot is already cached, the first repository access grant happens while the agent reads requirement sources. Any error there, also a hub refusal, makes that source `inaccessible` after one retry.
- **No manual redelivery.** A `failed` or `withheld` publication is never delivered again. A new task replaces it: a task command, or a new push when the PR author has write access.
- **A self-hosted Convex backend is not tried.** The hub uses no Convex Cloud-only feature, but no one has run it on a self-hosted backend.
