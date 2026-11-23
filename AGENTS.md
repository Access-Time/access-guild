# Agent guide

Self-hosted AI development factory. Start with [architecture](docs/architecture.md), then [coding standards](CODING_STANDARDS.md) and the [glossary](GLOSSARY.md). Use glossary terms in code and docs.

## Where things live

| Path               | Owns                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `agents/reviewer/` | Reviewer Eve agent: its own package, Dockerfile and runtime. `agent/` is Eve config; `src/` holds tested helpers. |
| `infra/`           | Operator CLI (`pnpm factory …`): credential bootstrap, provider login, startup, real acceptance checks.           |
| `compose.yaml`     | Self-hosted runtime: upstream CLIProxyAPI + reviewer.                                                             |
| `apps/`            | Supporting applications deployed separately (the GitHub bridge on Vercel). Not part of Compose.                   |
| `packages/`        | Integration packages and shared exchange contracts, added with their first real consumer.                         |
| `docs/evidence/`   | Recorded run evidence, including preserved prototype proofs.                                                      |

## Workflow

- Node 24, pnpm 10. `pnpm install`, then `pnpm validate` before committing (format/lint via Biome, `tsc`, Vitest, builds).
- `pnpm format` fixes formatting. Each package has `typecheck`, `test` and, where relevant, `build`.
- Runtime changes need the real acceptance run: `pnpm factory up && pnpm factory verify`. Container health alone is not proof.

## Hard rules

- Never read, print, log or commit `.state/` contents or `.env` values beyond non-secret settings.
- Never remove Docker volumes holding provider logins or Eve history (`docker volume rm`, `compose down -v`).
- Provider credentials belong to the proxy; agents get only a scoped proxy client key.
- Do not add placeholder services or packages for future roles or integrations.
