# Architecture

Status: factory foundation (first slice). Agreed design is summarized here; the glossary defines terms.

```text
                 Vercel (public HTTPS)                    Docker host (private)
GitHub ──webhook──▶ apps/github bridge ──▶ Board ◀──outbound── reviewer (Eve) ──▶ proxy ──▶ provider
                    (separate deployment)  (tasks)             127.0.0.1:3002     internal   (GPT Sol)
```

## Deployment boundaries

- **Self-hosted runtime (root `compose.yaml`)**: upstream CLIProxyAPI and the reviewer Eve agent. Started with `pnpm factory up` after credential bootstrap; plain `docker compose up` would skip the factory's env-override and ownership checks. No inbound public endpoint, tunnel or worker callback: agents reach Board and GitHub outbound only.
- **GitHub bridge (`apps/github`, Vercel)**: deployed independently from this monorepo. It verifies signed GitHub webhooks, admits review tasks to Board, and publishes accepted results. It is not in Compose and never needs network access to Docker services. It is delivered by the GitHub review intake slice; this foundation only reserves its workspace location and keeps Compose free of it.
- **Board (Vercel)**: authoritative task, claim and result store. Not self-hosted.

## Self-hosted runtime

| Service    | Image                                             | Reachability                            | State                                                                                                                              |
| ---------- | ------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `proxy`    | `eceasy/cli-proxy-api:v8.1.1` (digest pinned)     | project network only, no published port | provider OAuth in the external volume named by `PROXY_AUTH_VOLUME`; config from `.state/proxy/config.yaml`                         |
| `reviewer` | built from `agents/reviewer` (Node 24, Eve 1.3.0) | `127.0.0.1:${REVIEWER_PORT}`            | Eve sessions in volume `reviewer-data`; diagnostic evidence in volume `reviewer-evidence`; secrets mounted from `.state/reviewer/` |

The reviewer runs as `node` (built with the operator's uid/gid on Linux hosts so the 0400 bind-mounted secrets are readable; uid 1000 under Docker Desktop; never uid or gid 0, which the build, bootstrap and every factory command refuse and `verify` checks numerically on the running process), read-only root filesystem, all capabilities dropped, `no-new-privileges`, memory/CPU/PID limits, no Docker socket and no home mounts. The proxy is upstream and runs as its image's root user, with capabilities dropped and no published ports. `bootstrap` and `up` check read-only that existing reviewer volumes are owned by the configured uid (Docker copies image ownership only into a new volume) and stop with an explicit, data-preserving fix rather than changing them. Compose prefers exported shell variables over `.env`, so factory commands refuse any exported value that disagrees with a setting in `.env`.

### Model route

`agents/reviewer/src/proxy-model.ts` creates an explicit AI SDK OpenAI-compatible provider named `local-proxy` pointing at `http://proxy:8317/v1`. The scoped proxy client key is read from a mounted secret per request. Eve reports the model as `local-proxy/<model>`. Eve compiles the model identity at build time, so `REVIEWER_MODEL` is a build argument, recorded as the image label `io.access-guild.reviewer.model`; `pnpm factory status|up|verify` report the running container's label, not `.env`. There is no fallback model.

### Operator access

`agents/reviewer/src/bearer-auth.ts` admits Eve channel requests only with the operator bearer key (constant-time comparison, reread per request). Missing or malformed keys get 401; a missing, unreadable or empty key file is a loud configuration error (`src/credentials.ts`, shared with the proxy client key).

### Credentials

`pnpm factory bootstrap` writes `.state/` (0700 directories, 0400 files) and a non-secret `.env`. The proxy auth volume is declared external, so Compose never creates or deletes it; migration reuses the prototype's authenticated volume in place. Provider login (`pnpm factory login codex`) is an explicit interactive step.

## Persistence and diagnostics

Eve session/workflow storage lives in the `reviewer-data` volume (Eve local World, `retention: "default"`) and survives container restart and replacement. The factory does not prune it.

Local diagnostic evidence lives in a separate `reviewer-evidence` volume. `agents/reviewer/agent/instrumentation/diagnostics.ts` subscribes to Eve lifecycle events and records them through `src/evidence-store.ts`: one append-only NDJSON file per session, with the attempt reference (session title set by the Eve channel from `clientContext.attempt`), model runs, replies, tool calls and failures classified as auth/config/inference/tool/persistence. The store redacts runtime secret values on every write and bounds oversized values.

Retention (`DIAGNOSTIC_RETENTION_DAYS`, default 30, set by bootstrap) runs in the reviewer at startup and hourly, and on demand through `pnpm factory prune`. It removes sessions whose last activity is older than the period, including abandoned ones whose turn never settled, and touches nothing but session evidence files. Board and provider retention are separate policies. Operators read evidence through `pnpm factory sessions|inspect|prune`, which run `src/evidence-cli.ts` in a one-off container from the reviewer image with only the evidence volume mounted (read-only except for prune; no network, resource limits), so evidence stays readable when the reviewer is down. A review attempt maps to every session titled with it.

## Not yet present

Shared contracts (`packages/contracts`), the GitHub integration package and the bridge app arrive with their first real consumers. Future agent roles and integrations are added as sibling packages when needed.
