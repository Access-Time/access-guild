# Coding standards

Rules a reviewer checks and tools cannot. Biome, TypeScript and CI enforce format, lint and types. "Must" rules block a merge. "Should" rules need a stated reason to break.

## Code

- Keep modules focused and interfaces small. Add an abstraction only for a current need.
- Use the [glossary](GLOSSARY.md)'s terms in names, logs and docs.
- Validate data where it enters. Convex argument validators check the arguments of every hub function. Zod checks every body that comes in as data: a webhook payload, a stored report (with its report contract), a GitHub answer. Do not bypass types with casts or `any`.
- Do not write comments. Make the code explain itself with names, small functions, types and tests. A comment is allowed only for a fact the code cannot show, such as a quirk of an outside system, and is one short line. A comment that records a design decision or its reason belongs in an ADR in `docs/adr/` instead.
- Pin external dependencies to exact versions. Internal ones are `workspace:*`. Commit the lockfile with every dependency change.

## Code structure

- Name a file after the one concept it owns, in kebab-case, with a glossary term where one exists (`admission.ts`, `delivery-attempts.ts`).
- Group `src/` into folders by responsibility. A small package can stay flat. When `src/` has more than about 12 modules (tests not counted), split it. Name each folder after what its code does (`commands/`, `machine/`, `verify/`), never after a kind of file (`utils/`, `helpers/`, `types/`). Keep folders one level deep, and keep the entry point at the top of `src/` (`apps/factory-cli/src/cli.ts`).
- Keep a module's tests beside it as `<module>.test.ts`. Put test doubles and fixtures that several tests share in `testing/`, beside `src/`, never inside it. `src/` holds only shipped code and its tests.
- Keep platform entry points thin. A Convex function or a CLI command reads its settings and calls plain code that takes its dependencies (the database context, `fetch`, `now`, `log`, the GitHub App's JWT signer) as arguments. Tests call that code or the function directly.
- The hub (`apps/hub`) keeps its Convex entry points in `convex/`, one file for each concept (`board.ts`, `agents.ts`, `admission.ts`, `publisher.ts`). A file that starts with `"use node"` holds only Node actions, such as GitHub work that needs Node crypto. Its plain code lives in `src/`, grouped by role (`board/`, `agents/`, `github/`, `publisher/`). The Board's tables and validators live in `src/schema/`; `convex/schema.ts` only re-exports them, because Convex reads the schema from that file. Commit `convex/_generated/`. Run `pnpm --filter @access-guild/hub codegen` after you add or remove a `convex/` module or export. CI fails on a difference.
- Packages export TypeScript source through named subpaths in `package.json` `exports`, with no build step and no barrel `index.ts`. Export a test double only through a `./testing/…` subpath (`./testing/board-fake` in `packages/agent-worker`).
- An agent's Eve configuration lives in its `agent/` folder. Its own code lives in `src/`.
- Code moves to `packages/` only when a second package uses it.

## Boundaries

- Each agent is its own package, with its own Dockerfile and runtime. Agents never import each other.
- Source-specific code (GitHub today) lives in the hub, not in agents or contracts.
- Contracts hold serializable schemas for an exchange that exists. They hold no SDK types, credentials or helpers.
- Board is the only coordinator. It runs on Convex, in the hub. Use Convex scheduled functions only for Board's own rules: leases, publication and report clean-up. Do not add queues, other schedulers or application databases.

## Credentials

- Each credential has one owner, and only its owner holds it. It must never reach Board payloads, model context, images, logs or evidence.
  - Provider logins: the model API, outside this project. Agents get only the client key it issued.
  - GitHub App credentials: the hub, as its environment variables. No machine holds them.
  - The Convex deploy key: the hub operator, and the `CONVEX_DEPLOY_KEY` secret of this repository's `hub` GitHub environment for the `Deploy hub` workflow. It never goes to an agent.
  - The Convex preview deploy key: the hub operator, and the `CONVEX_PREVIEW_DEPLOY_KEY` repository secret for CI's `hub-preview` job. It makes only preview deployments, never the production one.
  - A machine key: its machine and its role. Only that role's container mounts it.
- Read secret files when they are used. Do not copy them into environment variables, config objects or errors. There are two exceptions: the hub's environment variables, and the Convex deploy key, which `hub-deploy` and `hub-env` give only to the Convex CLI child as `CONVEX_DEPLOY_KEY`. The `Deploy hub` workflow gives it only to its deploy step, and CI's `hub-preview` job gives the preview deploy key only to its deploy step.
- A repository access grant reaches git only in one child process's `GIT_CONFIG_*` environment. It never goes into arguments, remote URLs or files, and git's output is redacted.
- Fail closed. Name the unusable credential, never its value.

## Models and runtime

- Route models through an explicit model API provider. A bare model string goes through Vercel AI Gateway. Never fall back silently to another provider or model.
- Classify failures (auth, config, provider, inference, tool) so the operator can tell them apart.
- Do not log raw error objects: they can carry request bodies and headers.
- Containers run as non-root, with a read-only root filesystem, dropped capabilities, resource limits and only the mounts they need. No Docker socket and no host home directories.
- Agent containers publish no ports. The operator CLI reaches an agent's Eve server with `docker compose exec`. Reach the model API over HTTPS. Plain HTTP is allowed only for a model API on the same machine (`host.docker.internal`).

## Tests

- Test behavior at public seams: hub functions (in `convex-test`), the `BoardClient` interface (on its in-memory fake), HTTP routes, operator commands, provider transport. Do not test private helpers or snapshot prompts.
- A bug fix adds a test that fails without the fix.
- Expected values come from the rule, never from the same algorithm as the code.
- Fakes replace a service only at its transport boundary.
- The hosted acceptance (a real review and walkthrough on a hub dev deployment) uses the real services. The local acceptance (`pnpm local-acceptance`) and a rehearsal use local doubles. They prove the parts agree, not hosted behavior.
- Critical paths need explicit tests: webhook signatures, task claims and recovery, publication retries.
- Missing coverage for changed behavior is a required review fix.
