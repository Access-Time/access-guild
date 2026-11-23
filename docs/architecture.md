# Architecture

Status: factory foundation (first slice). Agreed design is summarized here; the glossary defines terms.

```text
                 Vercel (public HTTPS)                    Docker host (private)
GitHub ──webhook──▶ apps/github bridge ──▶ Board ◀──outbound── reviewer (Eve) ──▶ proxy ──▶ provider
                    (separate deployment)  (tasks)             127.0.0.1:3002     internal   (GPT Sol)
```

## Deployment boundaries

- **Self-hosted runtime (root `compose.yaml`)**: upstream CLIProxyAPI and the reviewer Eve agent. Started with `docker compose up -d` after credential bootstrap. No inbound public endpoint, tunnel or worker callback: agents reach Board and GitHub outbound only.
- **GitHub bridge (`apps/github`, Vercel)**: deployed independently from this monorepo. It verifies signed GitHub webhooks, admits review tasks to Board, and publishes accepted results. It is not in Compose and never needs network access to Docker services. It is delivered by the GitHub review intake slice; this foundation only reserves its workspace location and keeps Compose free of it.
- **Board (Vercel)**: authoritative task, claim and result store. Not self-hosted.

## Self-hosted runtime

| Service    | Image                                             | Reachability                            | State                                                                                                      |
| ---------- | ------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `proxy`    | `eceasy/cli-proxy-api:v8.1.1` (digest pinned)     | project network only, no published port | provider OAuth in the external volume named by `PROXY_AUTH_VOLUME`; config from `.state/proxy/config.yaml` |
| `reviewer` | built from `agents/reviewer` (Node 24, Eve 1.3.0) | `127.0.0.1:${REVIEWER_PORT}`            | Eve sessions in volume `reviewer-data`; secrets mounted from `.state/reviewer/`                            |

The reviewer runs as `node`, read-only root filesystem, all capabilities dropped, `no-new-privileges`, memory/CPU/PID limits, no Docker socket and no home mounts. The proxy is upstream and runs as its image's root user, with capabilities dropped and no published ports.

### Model route

`agents/reviewer/src/proxy-model.ts` creates an explicit AI SDK OpenAI-compatible provider named `local-proxy` pointing at `http://proxy:8317/v1`. The scoped proxy client key is read from a mounted secret per request. Eve reports the model as `local-proxy/<model>`. Eve compiles the model identity at build time, so `REVIEWER_MODEL` is a build argument. There is no fallback model.

### Operator access

`agents/reviewer/src/bearer-auth.ts` admits Eve channel requests only with the operator bearer key (constant-time comparison, reread per request). Missing or malformed keys get 401; a missing key file is a loud configuration error.

### Credentials

`pnpm factory bootstrap` writes `.state/` (0700 directories, 0400 files) and a non-secret `.env`. The proxy auth volume is declared external, so Compose never creates or deletes it; migration reuses the prototype's authenticated volume in place. Provider login (`pnpm factory login codex`) is an explicit interactive step.

## Persistence

Eve session/workflow storage lives in the `reviewer-data` volume and survives container restart and replacement. Explicit 30-day diagnostic retention and evidence capture belong to the diagnostics slice.

## Not yet present

Shared contracts (`packages/contracts`), the GitHub integration package and the bridge app arrive with their first real consumers. Future agent roles and integrations are added as sibling packages when needed.
