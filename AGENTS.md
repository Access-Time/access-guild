# Agent guide

Self-hosted AI development factory. Start with [architecture](docs/architecture.md), then [coding standards](CODING_STANDARDS.md) and the [glossary](GLOSSARY.md). Use glossary terms in code and docs.

## Where things live

| Path               | Owns                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents/reviewer/` | Reviewer Eve agent: its own package, Dockerfile and runtime, including its Board task lifecycle. `agent/` is Eve config; `src/` holds tested helpers.   |
| `infra/`           | Operator CLI (`pnpm factory …`): credential bootstrap, provider login, startup, real acceptance checks.                                                 |
| `compose.yaml`     | Self-hosted runtime: upstream CLIProxyAPI + reviewer.                                                                                                   |
| `apps/github/`     | GitHub bridge, its own Vercel project (not Compose): signed webhook intake admitting Board review tasks, and publication of accepted results to GitHub. |
| `packages/`        | Shared exchange contracts (`contracts/`: review request and review report/result); integration packages arrive with a real consumer.                    |
| `docs/evidence/`   | Recorded run evidence, including preserved prototype proofs.                                                                                            |

## Workflow

- Node 24, pnpm 10. `pnpm install`, then `pnpm validate` before committing (format/lint via Biome, `tsc`, Vitest, builds).
- `pnpm format` fixes formatting. Each package has `typecheck`, `test` and, where relevant, `build`.
- Runtime changes need the real acceptance run: `pnpm factory up && pnpm factory verify`. Container health alone is not proof. Review analysis or review tool changes add `--review` (real-model fixture reviews, tool inventory, denied capabilities).
- Bridge changes need hosted acceptance on the deployed bridge: `pnpm factory bridge-verify` (see README; `--repository-access` for the reviewer's repository access); publication changes need `pnpm factory publication-verify` (`--recovery` for scheduled publication recovery). Local rehearsal tests do not prove hosted delivery.
- Changes to what one capability hands another (review request, report or result contract, task labels, actors, publication records) need the composed rehearsal (`infra/src/review-journey.test.ts`) to pass, and the deployed journey (`pnpm factory journey-verify`, see README) before release.
- Reviewer Board lifecycle changes need hosted Board acceptance: `pnpm factory board-verify` (see README). Local-backend tests do not prove hosted claim semantics.

## Hard rules

- Never read, print, log or commit `.state/` contents or `.env` values beyond non-secret settings.
- Never remove Docker volumes holding provider logins or Eve history (`docker volume rm`, `compose down -v`).
- Provider credentials belong to the proxy; agents get only a scoped proxy client key. GitHub App credentials belong to the bridge's Vercel project.
- Do not register or install the GitHub App, link or deploy the bridge, set its Vercel variables or write to the hosted Board without the operator's explicit request.
- Do not add placeholder services or packages for future roles or integrations.
