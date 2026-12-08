# Agent guide

Read the [README](README.md) first: what the factory is, how its parts fit together and where each part lives. Then read the [coding standards](CODING_STANDARDS.md) and the [glossary](GLOSSARY.md). The code is the source of truth. Use glossary terms in code and docs.

## Before you finish

- Run `pnpm validate`. `pnpm format` fixes formatting.
- Check which acceptance runs the change needs in [Test your change](CONTRIBUTING.md#test-your-change). Report the ones you ran and the ones you could not run. A local rehearsal does not prove hosted behavior.
- In a pull request description you draft, keep the line `Human review: pending` (see [Coding agents](CONTRIBUTING.md#coding-agents)).

## Hard rules

- Never read, print, log or commit `.state/` contents or `.env` values, except non-secret settings.
- Never print a machine key or the Convex deploy key. Never send them to Board, logs or evidence. Never give the deploy key to an agent.
- A push to `master` deploys the hub. Do not push or merge to `master`, deploy the hub, set its environment variables, run its operator functions on a hosted deployment, register or install the GitHub App or write to the hosted Board unless the operator explicitly asks.
- Do not add placeholder services or packages for future roles or integrations.
