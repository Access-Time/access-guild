# Docker AI proxy proof of concept

**Throwaway feasibility prototype.** One CLIProxyAPI endpoint for Codex and Claude; no GitHub integration or project execution. The question: can subscription-backed proxy inference support our code/spec review loop, including file tools and fresh requests?

## Run

Requirements: Docker with Compose, Python 3.10+, available provider accounts.

From repository root:

```sh
./prototype/proxy/authorize.sh
```

Run directly in your own terminal. Script starts proxy, runs Codex device login, then Claude browser/manual-callback login, and lists available models. Credentials stay in Docker volume. To authorize one provider: `./prototype/proxy/authorize.sh codex` or `./prototype/proxy/authorize.sh claude`. If one login fails, script stops; rerun for that provider or select the other provider separately.

Individual commands remain available: `python3 prototype/proxy/poc.py up`, `login-device codex`, `login claude`, and `models`.

Login runs **inside the proxy container**. Open the printed provider URL. If asked for callback URL or authorization code, supply it to that login process; never paste credentials into source/config files. Host loopback callback ports 1455 (Codex), 54545 (Claude) map into the container. Device/browser login can require provider-side account settings. A login is not proof inference works.

Upstream OAuth can print a timeout but exit 0. The helper additionally checks that the requested provider has authenticated model routes; absent routes return an error. This is still not proof of inference.

If Codex browser callback fails, use device-code login instead:

```sh
python3 prototype/proxy/poc.py login-device codex
```

This prints a provider URL and short-lived code, without localhost redirect. Claude has no equivalent flag in this release; its login prompt accepts the final callback URL manually when automatic redirect cannot reach container.

Select exact model IDs returned by `models`, one per provider; no static model names assumed:

```sh
python3 prototype/proxy/poc.py smoke --codex-model '<codex-model-id>' --claude-model '<claude-model-id>'
python3 prototype/proxy/poc.py restart-check --codex-model '<codex-model-id>' --claude-model '<claude-model-id>'
```

Both providers must be authenticated and pass for overall PASS. Missing model/login yields INCOMPLETE, exit code 1. Reports live in ignored `prototype/proxy/.state/latest-report.json`; save separate before/after reports if retaining both runs.

Stop without deleting credentials:

```sh
python3 prototype/proxy/poc.py down
```

## What is checked

1. Unauthenticated clients are rejected.
2. Authenticated provider/model is available.
3. Chat Completions SSE stream reaches its terminal marker.
4. A forced `read_file` call reads only allowlisted `payments.py`; its result goes back to model.
5. Model reviews synthetic code against spec, finds separate seeded zero/type validation violations with explicit defect IDs and descriptions, supplies file/line findings, explanation, verdict, confidence 1–5, limitations.
6. New request without spec discloses unavailable spec and invents no requirement findings.
7. `restart-check` restarts proxy, verifies model availability persists, repeats inference checks.

This tests a small supplied review contract inspired by `james-review`, not full skill fidelity, full repository navigation, large-context performance, repeated-run reliability, or GitHub posting. Tool executor is the Python smoke client, not proxy. It never runs source code or accepts arbitrary file paths. Model findings are checked against known seeded defects; passing this fixture does not prove production review quality. Actual OAuth expiry/refresh is unverified unless explicitly observed and recorded.

## State and boundary

```text
smoke client -> localhost:8317 -> CLIProxyAPI -> selected provider
                    |                |
              local client key   OAuth auth volume
```

Compose pins upstream `v8.1.1`. Endpoint is `http://127.0.0.1:8317/v1`; client key is generated into ignored `.state/client-key`, mode 0600. Config also contains this key. Provider tokens stay in Docker named volume `access-guild-proxy-poc_auth`. Container restart/down preserves it. No host home mounts, Docker socket, GitHub tokens, or production project data. Management API/control panel disabled. Compose applies memory/CPU limits and drops capabilities; upstream image still runs as root within container. Local host/Docker administrators can read credential state.

## Provider compatibility

CLIProxyAPI implements OAuth itself; it does not run official Codex/Claude CLI behind its endpoint. Project-documented support is not upstream provider authorization. Anthropic explicitly restricts third-party Claude.ai login/intermediation in its [authentication rules](https://code.claude.com/docs/en/legal-and-compliance). This prototype establishes technical behavior only; it does not establish permission to use subscription access for unattended services. Official CLI runtime wrappers or API-key access are separate architectures.

Sources: [Docker guide](https://help.router-for.me/docker/docker-compose), [pinned upstream config](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.1/config.example.yaml), [release](https://github.com/router-for-me/CLIProxyAPI/releases/tag/v8.1.1).
