# Access Guild factory

Self-hosted AI development factory. Eve agents and the model proxy run in Docker; the GitHub bridge runs on Vercel; Vercel Board coordinates work. The first agent is the PR reviewer. See [architecture](docs/architecture.md) and [glossary](GLOSSARY.md).

## Requirements

Docker with Compose v2, Node 24 and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`). Then `pnpm install`.

## Run the factory runtime

Credential bootstrap is separate from startup and only needs to happen once per machine.

```sh
# 1. Provision local credentials (idempotent; never prints secret values).
#    Reuse an existing provider-auth volume, or omit the flag to create an empty one.
pnpm factory bootstrap --proxy-auth-volume access-guild-proxy-poc_auth

# 2. Only if the auth volume is new or the provider login expired (interactive, in your terminal):
pnpm factory login codex

# 3. Start proxy + reviewer (plain `docker compose up -d --build` works too).
pnpm factory up

# 4. Prove it works end to end with real inference.
pnpm factory verify
```

`verify` checks that missing/malformed credentials are rejected by both the reviewer and the proxy, runs a real authenticated Eve turn through the proxy to GPT Sol, checks container hardening and published ports, and scans the reviewer image for runtime secrets. Add `--restart` (restart persistence), `--provider-failure` (an unavailable model fails visibly, without fallback) and `--evidence DIR` (write synthetic evidence).

Other commands: `pnpm factory status`, `pnpm factory down` (stops services; never removes volumes or credentials). Never run `docker compose down -v` or remove the proxy auth volume: it holds provider logins.

### What bootstrap creates

| Item                             | Location                      | Notes                                           |
| -------------------------------- | ----------------------------- | ----------------------------------------------- |
| Proxy config with client API key | `.state/proxy/config.yaml`    | mode 0400, directory 0700                       |
| Reviewer proxy client key        | `.state/reviewer/proxy-key`   | same key; mounted as a Compose secret           |
| Reviewer operator key            | `.state/reviewer/eve-key`     | bearer key for the reviewer API                 |
| Compose settings                 | `.env`                        | non-secret: state dir, auth volume, model, port |
| Provider auth volume             | Docker volume named in `.env` | external to Compose; reused, never deleted      |

`.state/` and `.env` are gitignored and excluded from image builds. Set `--state-dir` to keep state elsewhere. On Linux hosts, the reviewer runs as uid 1000, so the reviewer secret files must be readable by that uid.

### Model selection

The reviewer uses `gpt-6.1-sol` through the proxy's OpenAI-compatible route. Eve compiles the model into the image, so change it with `pnpm factory bootstrap --model <id>` followed by `pnpm factory up` (rebuild). There is no fallback provider: an unavailable model fails the turn with `MODEL_CALL_FAILED`.

### Inspecting sessions

The reviewer API listens on `http://127.0.0.1:3002` (loopback only). Sessions can be streamed with the operator key, e.g. `GET /eve/v1/session/<id>/stream`, or inspected with `eve remote connect --url http://127.0.0.1:3002`. Session history persists in volume `access-guild-factory_reviewer-data`.

## Contributing

Read [AGENTS.md](AGENTS.md) and [coding standards](CODING_STANDARDS.md). `pnpm validate` runs format/lint, typecheck, tests and build, as CI does.
