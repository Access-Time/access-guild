# Contributing to Access Guild

Contributions can include bug fixes, tests, documentation, new agents and improvements to the bridge, the runtime or the operator CLI.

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

- The part that fails: an agent (such as the reviewer), the bridge, Board publication or the operator CLI.
- The commit you run, your Node.js and Docker versions and your operating system.
- Numbered steps that reproduce the problem.
- The expected behavior and the actual behavior.
- The relevant error output, such as `pnpm factory status` or `docker compose logs reviewer`.

Remove credentials, agent keys, session tokens, pairing codes, `.env` values and `.state/` contents from all examples and logs. Remove private repository content and personal data too.

For a feature request, describe the task you cannot complete, your current workaround and the behavior you want.

## Set up development

Use Node.js 24 (not 24.5) and the exact pnpm version in `package.json` under `packageManager`. Use Docker with Compose v2 for runtime changes.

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

Unit tests and `pnpm validate` need no credentials. To run the factory itself, follow the [setup guide](docs/setup.md). It needs a model API, a deployed bridge and a machine paired with it.

## Make a change

- Follow the issue approval rule above. Keep the change within the approved scope.
- Keep each pull request focused on one problem. Avoid unrelated cleanup and dependency updates.
- Put each change where the [repository layout](README.md#repository-layout) says that part lives. Put code in `packages/` only when an agent, the bridge or the CLI really shares it.
- Do not add placeholder services or packages for future roles or integrations.
- Follow the [code structure](CODING_STANDARDS.md#code-structure): file names, tests beside their module and thin platform entry points.
- Update the documentation when behavior changes. Record a significant design decision as an ADR in `docs/adr/`.
- Pin dependencies as the [coding standards](CODING_STANDARDS.md#code) say, and include `pnpm-lock.yaml` with dependency changes.
- Run `pnpm format` to fix formatting.

Never commit secrets. The [coding standards](CODING_STANDARDS.md#credentials) say where each credential belongs.

### Add an agent

An agent is one Eve agent in its own container. The operator CLI handles every agent the same way. To add one:

1. Add its role to `AGENT_ROLES` in `packages/contracts/src/agent-pairing.ts`.
2. Add its definition to `apps/factory-cli/src/machine/agents.ts`: the default model and port, and the workspace packages it uses.
3. Put its package in `agents/<role>/`, with a `Dockerfile` that takes the `AGENT_MODEL`, `AGENT_UID` and `AGENT_GID` build arguments and sets the `io.access-guild.model` label. Give it a `Dockerfile.dockerignore` that excludes everything, then lets in only its manifests, its sources and the workspace packages from step 2, without tests. A unit test checks that.
4. Make its Eve agent answer a hello-world request with exactly `Hello world`. `verify` uses that turn.
5. Write its agent worker definition in `src/<role>.ts` with `defineAgentWorker` (`@access-guild/agent-worker`). Give it the role, the task (kind, reply words and deadline setting), the brief, the output schema (zod), the result and the contract. Add a workspace only when the task needs one, such as `pullRequestWorkspace` (`@access-guild/repository/pull-request-workspace`) for a PR snapshot.
6. Put the agent's own checks in their own module. A check returns only problems that the model can fix. The pipeline sends them back to the same session as a correction.
7. Start the agent from `agent/instrumentation/board-worker.ts` with `defineInstrumentation(agentWorkerInstrumentation(<definition>))`. The pipeline gives it the lifecycle: pause, resume, the startup gate and a check that its workspace is writable.
8. Add tests: its checks, its attempt through a scripted Eve, one integration test on a local Board and a golden test of its Board records.
9. Add its service to `compose.yaml`. Merge the `x-agent`, `x-agent-build-args` and `x-agent-environment` templates. Give it its own `<role>_eve_key` secret, port and volumes, and mount `<state dir>/<role>/control` read-only at `/run/control`.
10. Add a build of its image to the `runtime-image` job in `.github/workflows/ci.yml`, with the root uid and gid refusal check.

`bootstrap` then makes its operator key and control folder, `up` starts it, `pause` and `resume` control it, `verify` checks it, and CI checks its hardening, with no other CLI changes. Two parts are still reviewer-specific: the Board settings (`board-setup`, `BOARD_CHANNEL`) and some setup wording. An agent that needs its own Board channel needs CLI changes there. Every paired machine runs every agent role. This machine's model API key and agent key are shared by all agents.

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

| Command                        | Purpose                                                                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm validate`                | Run every check: format and lint (Biome), types, Vitest and builds. CI runs it on every pull request to `master`, checks `compose.yaml` and its hardening, and builds the reviewer image. |
| `pnpm format`                  | Fix formatting.                                                                                                                                                                           |
| `pnpm typecheck`               | Check types in all packages.                                                                                                                                                              |
| `pnpm test`                    | Run the Vitest tests in all packages.                                                                                                                                                     |
| `pnpm --filter <package> test` | Run one package's tests, for a shorter feedback cycle.                                                                                                                                    |

Add direct tests for new or changed logic. Add a regression test for a bug fix. Cover the observable behavior, the relevant boundary cases and the errors.

Some changes also need a real acceptance run. Unit tests and container health alone do not prove them:

| Change                                             | Run                                                                                                |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Agent runtime or lifecycle                         | `pnpm factory up && pnpm factory verify`, then `pause`, `up` and `resume`                          |
| Agent pairing, the agent registry or sessions      | The manual pairing proof in [setup Step 6](docs/setup.md#step-6-prove-pairing)                     |
| Bridge, publication or what one part hands another | A real review on the deployed bridge, as in [setup Step 7](docs/setup.md#step-7-first-real-review) |

The hosted checks need a maintainer's bridge, so say in the pull request which ones you could not run. Automated integration and end-to-end tests are planned (issue #29). Documentation-only changes need a check of links, commands and accuracy. They do not need the test suites.

## Submit a pull request

1. Update your branch with the latest changes from the repository's `master` branch.
2. Review your diff. Remove generated output, debug code, credentials and unrelated changes.
3. Push your branch to your fork and open a pull request against `master`.
4. Give the pull request a clear title. Describe the problem and the resulting behavior. Link the issue and the approval comment, or explain why the change is a straightforward correction.
5. List the checks you ran and their results. Explain any skipped or failing checks.
6. Respond to review comments and keep the pull request description current as the change evolves.

Small pull requests are easier to review. Use a draft pull request when you want feedback before the work is complete.

Deployments of the bridge, GitHub App changes and writes to the hosted Board are maintainer tasks.
