# Contributing to Access Guild

Contributions can include bug fixes, tests, documentation, new agents and improvements to the hub, the runtime or the operator CLI.

Read the [README](README.md) for what the factory does and how its parts fit together. Follow the [coding standards](CODING_STANDARDS.md) and use the terms in the [glossary](GLOSSARY.md). The code is the source of truth.

## Before you start

1. Search the existing [issues](https://github.com/Access-Time/access-guild/issues) and pull requests for related work.
2. Open a **Bug report** or **Feature request** from the [issue templates](https://github.com/Access-Time/access-guild/issues/new/choose). Explain why the change is needed and the expected result.
3. Wait for a maintainer to approve the issue's scope in a comment before you implement it.

Only straightforward corrections, such as typos or broken documentation links, can go directly to a pull request without an approved issue. Changes to behavior need an approved issue, even when the code change is small. If you are not sure, open an issue first.

Keep the implementation within the approved scope. If the scope changes, update the issue and get maintainer approval before you do the additional work.

Keep discussions respectful. Explain the problem with a change and suggest a useful next step.

## Contribution flow

1. Open an issue that explains the need.
2. Get maintainer approval before implementation.
3. Make the approved change and add the required tests.
4. Open a pull request that links the issue and the approval comment. Report the validation results.
5. Address review comments. A maintainer reviews the change for merge.

For a straightforward correction covered by the exception above, start with the change and explain it in the pull request.

## Report a bug or suggest a feature

For a bug report, include:

- The part that fails: an agent (such as the reviewer), the hub (admission, Board or publication) or the operator CLI.
- The commit you run, your Node.js and Docker versions and your operating system.
- Numbered steps that reproduce the problem.
- The expected behavior and the actual behavior.
- The relevant error output, such as `pnpm factory status` or `docker compose logs reviewer`.

Remove credentials, machine keys, the Convex deploy key, `.env` values and `.state/` contents from all examples and logs. Remove private repository content and personal data too.

For a feature request, describe the task you cannot complete, your current workaround and the behavior you want.

## Set up development

Use Node.js 24 and the exact pnpm version in `package.json` under `packageManager`. Use Docker with Compose v2 for runtime changes.

1. Fork the repository on GitHub.
2. Clone your fork and open its root folder in a terminal.
3. Install the pinned pnpm version if it is not available.
4. Install the dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

5. Create a branch for your change:

   ```sh
   git switch -c fix/short-description
   ```

Unit tests, `pnpm validate` and `pnpm local-acceptance` need no credentials. To run the factory itself, follow the [setup guide](docs/setup.md). It needs a model API, a deployed hub and a machine key for each role the machine runs.

## Make a change

- Follow the issue approval rule above. Keep the change within the approved scope.
- Keep each pull request focused on one problem. Avoid unrelated cleanup and dependency updates.
- Put each change where the [repository layout](README.md#repository-layout) says that part lives. Put code in `packages/` only when an agent, the hub or the CLI really shares it.
- Do not add placeholder services or packages for future roles or integrations.
- Follow the [code structure](CODING_STANDARDS.md#code-structure): file names, tests beside their module and thin platform entry points.
- Update the documentation when behavior changes. Record a significant design decision as an ADR in `docs/adr/`.
- Pin dependencies as the [coding standards](CODING_STANDARDS.md#code) say, and include `pnpm-lock.yaml` with dependency changes.
- Run `pnpm format` to fix formatting.

Never commit secrets. The [coding standards](CODING_STANDARDS.md#credentials) say where each credential belongs.

### Add an agent

An agent is one Eve agent in its own container. The operator CLI handles every agent the same way. To add one:

1. Register it: add `<role>: "<task kind>"` to `ROLE_TASK_KINDS` in `packages/contracts/src/agent-roles.ts`. This is the only list of agents. The hub's validators, the machine key roles, admission, the agent worker and the operator CLI all read it.
2. Give the hub its task kind's behavior. `pnpm typecheck` names each place: the report contract (`apps/hub/src/board/report-check.ts`) and the publisher (`apps/hub/src/publisher/publication.ts`). Admission admits every registered kind on its own, so a kind never waits for or blocks another. A kind other than `review` completes with `{ kind }` and no summary.
3. The operator CLI builds the agent from its role: the Compose service and image, the Dockerfile at `agents/<role>/Dockerfile`, the secret files and the `<ROLE>_MODEL` setting. Every agent uses the same workspace packages, including `apps/hub` (`package.json` and `convex/_generated/`) for the hub's typed function references.
4. Put its package in `agents/<role>/`, with a `Dockerfile` that takes the `AGENT_MODEL`, `AGENT_UID` and `AGENT_GID` build arguments and sets the `io.access-guild.model` label. Give it a `Dockerfile.dockerignore` that excludes everything, then lets in only its manifests, its sources and the workspace packages from step 3, without tests. A unit test checks that.
5. Make its Eve agent answer a hello-world request with exactly `Hello world`. `verify` uses that turn.
6. Write its agent worker definition in `src/<role>.ts` with `defineAgentWorker` (`@access-guild/agent-worker`). Give it the role, the task (log words, deadline setting and completion summary), the brief, the output schema (zod), the result and the contract. Its task kind comes from its role in the registry. Add a workspace only when the task needs one, such as `pullRequestWorkspace` (`@access-guild/repository/pull-request-workspace`) for a PR snapshot.
7. Put the agent's own checks in their own module. A check returns only problems that the model can fix. The pipeline sends them back to the same session as a correction.
8. Start the agent from `agent/instrumentation/board-worker.ts` with `defineInstrumentation(agentWorkerInstrumentation(<definition>))`. The pipeline gives it Board access through the hub, the lifecycle (pause, resume, the startup gate and a check that its workspace is writable) and its start-up `whoami` check.
9. Add tests: its checks, its attempt through a scripted Eve, and one integration test on the in-memory `BoardClient` fake (`@access-guild/agent-worker/testing/board-fake`). Add hub tests for its admission and publication in `convex-test`, and add the agent to the composed rehearsal in `packages/rehearsal`.
10. Add its service to `compose.yaml`, named as its role. Merge the `x-agent`, `x-agent-build-args` and `x-agent-environment` templates. Give it its own `<role>_machine_key` secret (from `<state dir>/<role>/machine-key`), its own `<role>_eve_key` secret and its volumes, and no `ports`. Mount `<state dir>/<role>/control` read-only at `/run/control`. Pass its `<ROLE>_CONTEXT_WINDOW_TOKENS` setting in its `environment`. Give the CI jobs in `.github/workflows/ci.yml` its `<ROLE>_MODEL` setting. A unit test checks that the folders in `agents/` match the registered roles, and CI checks that `compose.yaml` has a service with both secrets for each folder.
11. CI builds the image of every folder in `agents/`.

`bootstrap` then makes its operator key, its empty machine key file and its control folder. `machine-key <role>` stores its machine key, `up` starts it when it has one, `pause` and `resume` control it, `verify` checks it, and CI checks its hardening, with no other CLI changes. A hub operator makes a machine key for the new role on each machine that runs it. This machine's model API key is shared by all agents.

## Coding agents

You can use coding agents to help with a contribution. The same issue approval, coding standards and testing rules apply.

A person must review every change before requesting maintainer review. Fully automated submissions without human review are not accepted. You are responsible for the submitted change, including code, tests, documentation and dependencies that an agent produced.

Before you request review:

1. Read the complete diff and remove unrelated changes.
2. Check that the change solves the approved problem and that the tests check the expected behavior.
3. Verify the reported checks and their results. Explain anything that was skipped or failed.
4. Make sure you can explain how the change works and respond to review comments.

### Human review marker

The pull request template starts with `Human review: pending`. After the review above, the human contributor replaces it with `Human review: complete`.

**Instruction for coding agents:** Include the exact line `Human review: pending` in every pull request description you draft. Leave this marker for the human contributor to update. Do not remove it or claim that human review is complete on their behalf. You can report the checks you ran separately.

This marker is a reminder and a signal of pending review. Its presence or absence does not prove who reviewed the change.

## Test your change

Run the commands from the repository root.

| Command                        | Purpose                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm validate`                | Run every check: format and lint (Biome), types, Vitest and builds. CI runs it on every pull request to `master`, checks that the hub's generated code is current, deploys the hub to a Convex preview deployment for a pull request from this repository (not from a fork), checks `compose.yaml` and its hardening, and builds the reviewer and explainer images. |
| `pnpm format`                  | Fix formatting.                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm typecheck`               | Check types in all packages.                                                                                                                                                                                                                                                                                                                                        |
| `pnpm test`                    | Run the Vitest tests in all packages.                                                                                                                                                                                                                                                                                                                               |
| `pnpm --filter <package> test` | Run one package's tests, for a shorter feedback cycle.                                                                                                                                                                                                                                                                                                              |

Add direct tests for new or changed logic. Add a regression test for a bug fix. Cover the observable behavior, the relevant boundary cases and the errors.

The Vitest tests cover three seams. The hub's functions run in `convex-test`, an in-memory Convex runtime, with a GitHub double. The agent worker pipeline and both agents run on an in-memory `BoardClient` fake. The composed rehearsal (`packages/rehearsal`) runs the real hub functions behind the `BoardClient` interface with the real reviewer and explainer, scripted Eve sessions and a GitHub double. A rehearsal proves the parts agree. It does not prove hosted behavior.

Some changes also need an acceptance run. Unit tests and container health alone do not prove them:

| Change                                                                    | Run                                                                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Agent runtime or lifecycle                                                | `pnpm factory up && pnpm factory verify`, then `pause`, `up` and `resume`                                                              |
| The hub, Board, machine keys, publication, or what one part hands another | `pnpm local-acceptance`                                                                                                                |
| The same, before a release or when hosted behavior matters                | A real review and walkthrough on your own hub dev deployment, as in [Use your own hub](docs/setup.md#use-your-own-hub-for-development) |
| An agent's image or its `Dockerfile.dockerignore`                         | Build both agent images, as CI does                                                                                                    |

`pnpm local-acceptance` needs Docker, but no Convex account, no hosted deployment and no model API cost. It starts a local Convex backend from the pinned `convex` package and pushes the hub's functions to it. It points the hub at local doubles: a GitHub double, a git server over HTTPS with a throwaway CA, and a model API double with fixed answers. It runs the real reviewer and explainer containers in their own Compose project, each with a machine key made by the hub's internal function. It sends a signed webhook, then checks that both tasks are claimed, completed and published (one review with its publication marker and one walkthrough comment), and that the task events show each path. Then it revokes the reviewer's machine key and checks that the reviewer halts as `blocked` with the reason, while the explainer keeps working.

For a change to the previous review or its follow-ups, the hosted run is one real PR with two heads. Push a second head after the first review is published, and check that the second review has the section "Since the previous review" with a link to the first review.

Say in the pull request which acceptance runs you did and which you could not do. A hosted run needs your own Convex dev deployment and test GitHub App. Documentation-only changes need a check of links, commands and accuracy. They do not need the test suites.

## Submit a pull request

1. Update your branch with the latest changes from the repository's `master` branch.
2. Review your diff. Remove generated output, debug code, credentials and unrelated changes.
3. Push your branch to your fork and open a pull request against `master`.
4. Give the pull request a clear title. Describe the problem and the resulting behavior. Put the approved spec under the `## Spec` heading (see [The spec section](#the-spec-section)). Link the issue and the approval comment, or explain why the change is a straightforward correction.
5. List the checks you ran and their results. Explain any skipped or failing checks.
6. Respond to review comments and keep the pull request description current as the change evolves.

Small pull requests are easier to review. Use a draft pull request when you want feedback before the work is complete.

### The spec section

The reviewer checks the change against the spec. The spec is the text under the `## Spec` heading of the pull request description. Paste the approved spec there, for example the scope that the maintainer approved in the issue. A short text is enough for a small change. A link is context, not a spec: the hub reads no issue and no linked page.

- The heading is `## Spec`, in any case. The section ends at the next `#` or `##` heading outside a code fence. A `# comment` line in a fenced shell block stays in the spec.
- HTML comments, such as the template's placeholder, do not count. Close every `<!--` with `-->`: an unclosed comment hides the rest of the description, including the spec.
- The hub keeps the spec with the task when it admits the task. An edit to the description after that does not change a running review.
- The rest of the description is context for the reviewer and the explainer, not a requirement.

When the description has no spec, the automatic review does not run. The walkthrough still runs. The hub posts one spec notice on the pull request. To continue, do one of these:

- Add the approved spec under a `## Spec` heading in the description, then comment `/review`.
- As a person with write access, comment `/review` to confirm a review without a spec. The review is then a general review, and it says who confirmed it.

Only a person with write access can run `/review`. A contributor without write access adds the section and asks a person with write access to comment `/review`.

A merge to `master` deploys the hub: the `Deploy hub` workflow runs CI again, then deploys the functions to the hub's production deployment. Manual deployments of the hub, changes to its environment variables or machine keys, GitHub App changes and writes to the hosted Board are maintainer tasks.
