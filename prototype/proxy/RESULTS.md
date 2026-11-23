# Proxy prototype evidence

Status: **PASS for the synthetic review smoke suite on both providers, before and after proxy restart.**

## What was proved

Real inference succeeded through Docker CLIProxyAPI for `gpt-6.1-sol` (Codex) and `claude-sonnet-5-5` (Claude). Each model completed an SSE stream, requested allowlisted `payments.py` through a file tool, consumed the tool result, and returned a structured code/spec review. Both identified zero-amount and boolean/fractional validation defects, supplied file/line findings, explanation, FAIL verdict, and confidence 1/5 in the deliberately broken code. No application code was executed.

New requests without a spec correctly reported unavailable requirements and produced no invented spec findings. Restart preserved authenticated model availability, and the full inference suite passed again on both providers without another login.

## Evidence

- [Before restart](evidence/before-restart.json)
- [After restart](evidence/after-restart.json)

Reports contain synthetic review data, not provider credentials.

Executed commands:

```sh
python3 prototype/proxy/poc.py smoke --codex-model gpt-6.1-sol --claude-model claude-sonnet-5-5
python3 prototype/proxy/poc.py restart-check --codex-model gpt-6.1-sol --claude-model claude-sonnet-5-5
```

Both exited 0 with overall PASS. This means the proxy suite passed; the fixture's FAIL verdict is the expected correct review outcome.

## Environment and local checks

- macOS arm64, Docker Desktop Linux engine 28.5.1, Compose v2.40.2.
- CLIProxyAPI v8.1.1, upstream commit `6eb8554`.
- Image digest `sha256:e2f9c436ff992ef5830227ccc9fb67d40246bb1420708fbcd18e1de675e88c98`.
- Python compilation, shell syntax/help, Compose validation and container startup passed.
- Anonymous model discovery returned HTTP 401; keyed discovery HTTP 200; disabled management HTTP 404.
- No Git repository exists in workspace; no prototype branch/commit captured. Stable source retained under `prototype/proxy/`.

## Source review

Independent Standards and Spec reviewers found false-pass risks in provider attribution and seeded-defect detection. Fixed locally: require distinct provider-owned model routes and separate defect identifiers/descriptions. Regression checks verified both fixes. Login helper also rejects upstream exit 0 without authenticated model routes; initial OAuth timeouts demonstrated why this matters.

## Limits

This is a small synthetic code/spec review, not full repository or GitHub integration. The transport/fixture checks do not prove broad review quality, large-context behavior, cross-request isolation beyond the exercised requests, or long-running reliability. Actual credential expiry/refresh was not observed. Successful technical use does not establish upstream authorization for third-party subscription proxies.
