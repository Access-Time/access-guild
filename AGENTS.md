# Agent guide

Self-hosted AI development factory. Start with [architecture](docs/architecture.md), then [coding standards](CODING_STANDARDS.md) and the [glossary](GLOSSARY.md). Use glossary terms in code and docs.

## Where things live

| Path               | Owns                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents/reviewer/` | Reviewer Eve agent: its own package, Dockerfile and runtime, configured on the shared packages (Board task lifecycle through the bridge's Board gateway). `agent/` is Eve config; `src/` holds review-specific code.                                                                                                                                                                               |
| `infra/`           | Operator CLI (`pnpm factory …`): guided setup, credential bootstrap, model endpoint setup, startup, real acceptance checks.                                                                                                                                                                                                                                                                        |
| `compose.yaml`     | Self-hosted runtime: the reviewer. The model endpoint runs outside this project; the reviewer gets only its URL and a client key.                                                                                                                                                                                                                                                                  |
| `apps/github/`     | GitHub bridge, its own Vercel project (not Compose): signed webhook intake admitting Board review tasks, the reviewer's Board gateway, agent pairing (the agent registry and session tokens), and publication of accepted results to GitHub.                                                                                                                                                       |
| `packages/`        | Shared exchange contracts (`contracts/`: review request and review report/result) and code shared by agents: `agent-runtime/` (credentials, operator auth, Eve sessions, model endpoint), `repository-snapshot/` (pinned read-only repository snapshots, requirement sources), `board-worker/` (Board task lifecycle, generic over a task type). Integration packages arrive with a real consumer. |
| `docs/evidence/`   | Recorded run evidence, including preserved prototype proofs.                                                                                                                                                                                                                                                                                                                                       |

## Workflow

- Node 24, pnpm 10. `pnpm install`, then `pnpm validate` before committing (format/lint via Biome, `tsc`, Vitest, builds).
- `pnpm format` fixes formatting. Each package has `typecheck`, `test` and, where relevant, `build`.
- Runtime changes need the real acceptance run: `pnpm factory up && pnpm factory verify`. Container health alone is not proof. Review analysis or review tool changes add `--review` (real-model fixture reviews, tool inventory, denied capabilities).
- Bridge changes need hosted acceptance on the deployed bridge: `pnpm factory bridge-verify` (see [setup](docs/setup.md#step-6-prove-the-hosted-path); `--repository-access` for the reviewer's repository access); publication changes need `pnpm factory publication-verify` (`--recovery` for scheduled publication recovery). Local rehearsal tests do not prove hosted delivery.
- Changes to what one capability hands another (review request, report or result contract, task labels, actors, publication records) need the composed rehearsal (`infra/src/review-journey.test.ts`) to pass, and the deployed journey (`pnpm factory journey-verify`, see [setup](docs/setup.md#step-6-prove-the-hosted-path)) before release.
- Reviewer Board lifecycle changes need hosted Board acceptance: `pnpm factory board-verify` (see [setup](docs/setup.md#step-6-prove-the-hosted-path)). Local-backend tests do not prove hosted claim semantics.

## Hard rules

- Never read, print, log or commit `.state/` contents or `.env` values beyond non-secret settings.
- Provider credentials belong to the model endpoint, outside this project; agents get only the client key it issued. GitHub App credentials belong to the bridge's Vercel project.
- Board credentials belong to the bridge's Vercel project; the reviewer holds only its own agent key (or the legacy reviewer access key) and gets short-lived session tokens from the bridge.
- `AGENT_ADMIN_SECRET` belongs to the bridge's Vercel project and the operator's trusted machine. Never send it to an agent, Board, logs or evidence. Never print an agent key, session token or pairing code (`pair create` shows its code only to the operator who made it).
- Do not register or install the GitHub App, link or deploy the bridge, set its Vercel variables or write to the hosted Board without the operator's explicit request.
- Do not add placeholder services or packages for future roles or integrations.
