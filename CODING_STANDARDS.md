# Coding standards

Project-specific judgment rules. Formatting, lint and type rules are enforced by Biome, TypeScript and CI; do not restate them here.

## Ownership and boundaries

- Each agent is an independent package with its own dependencies, Dockerfile and runtime. Agents never import from each other.
- Platform-specific code (GitHub, later Notion) lives in its integration package, not in agents or contracts.
- Shared contracts hold serializable request/result schemas for an exchange that actually exists, validated where data crosses the boundary. No vendor SDK types, credentials or general helpers.
- Board is the coordination authority. Do not add local queues, coordinators or application databases.

## Credentials

- Each credential has one owner: provider logins with the model endpoint (outside this project), the client key it issued with agents, GitHub App secrets and `AGENT_ADMIN_SECRET` with the hosted bridge (and the operator's trusted machine), each agent key with its own machine. Never pass credentials through Board payloads, model context, build contexts, images, logs or evidence.
- Read secret files at use time from mounted paths; do not copy them into environment variables, config objects or error messages. The Vercel-hosted bridge is the exception: its secrets are sensitive project environment variables, read per request and never logged or echoed. The second, narrow exception is the reviewer's Board handle: `@vercel/board` reaches a board at a URL only through `BOARD_URL` and `BOARD_TOKEN`, so `gatewayBoard()` (`packages/board-worker/src/gateway-board.ts`, called by `reviewerBoard()` in `agents/reviewer/src/board-access.ts`) sets them to the Board gateway URL and the reviewer's bearer in the reviewer's own process, for that handle only. For a paired machine the bearer is a short-lived session token that `renewingGatewayBoard()` replaces in `BOARD_TOKEN` before it expires; for the legacy key it is the reviewer access key. Child processes must not inherit `BOARD_*` (git children strip it, see `packages/repository-snapshot/src/git.ts`), and a rotated key applies at restart. Remove this exception when `@vercel/board` lets a handle take a URL and token directly.
- A repository access grant reaches git only as an `http.extraHeader` in the `GIT_CONFIG_*` environment of that one git child process: never in its arguments (visible to other processes), a remote URL, a config file or the reviewer's own environment, and redacted from git's output.
- Fail closed on missing or malformed credentials, with an error that says which credential is unusable without echoing it.

## Model access

- Route models through an explicit provider instance (the model endpoint's compatible provider). A bare model string routes through Vercel AI Gateway.
- Never add silent fallbacks to another provider or model. Failures must reach the operator with a distinguishable cause (auth, config, provider, inference).

## Runtime

- Authored containers run as a non-root user with a read-only root filesystem, dropped capabilities, resource limits and only the mounts they need. No Docker socket and no host home directories.
- Only operator APIs are published, on loopback. Debug and management interfaces stay private. The model endpoint is reached over HTTPS. Plain HTTP is accepted only for an endpoint on the same machine (`host.docker.internal`).
- Product repositories are cloned at runtime into disposable workspaces, never vendored into this repository.

## Diagnostics

- Do not log raw error objects: they can carry request bodies and headers.
- Classify failures so operators can tell auth/config (needs login or bootstrap) from inference and tool failures.

## Tests

- Test behavior at agreed public seams: HTTP/channel boundaries, operator commands, provider transport. Do not test private helpers or assert prompt snapshots.
- Deterministic failure tests may replace external services at their transport boundary (for example, a stub OpenAI-compatible server). Acceptance always uses the real model endpoint and Eve, and proves both successful inference and rejected unauthorized access.
- Critical paths need explicit tests: webhook signature verification, task claim/recovery, publication reconciliation (as those slices land).
