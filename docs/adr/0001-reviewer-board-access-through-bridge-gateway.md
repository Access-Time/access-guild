---
status: accepted
---

# The reviewer reaches Board only through the bridge's Board gateway

The reviewer in Docker needs Board to claim and complete review tasks, but a Vercel token cannot be limited to Board: it acts on the whole team. So the reviewer holds no Board credential. It calls the GitHub bridge's Board gateway with its reviewer access key, and the gateway forwards an allowlist of the reviewer's own task work, with the bridge deployment's OIDC credential, a fixed `reviewer` profile and `x-board-can` narrowing to the review channel. We chose this over a local credential sidecar (a Vercel credential would still sit on the Docker host), our own OIDC issuer (Board-only, but unverified on the hosted board and more to run), and a dedicated Vercel account (still broad Vercel API access).

Consequences: the reviewer and the bridge share one Board principal, so reviewers trust the bridge producer's actor (`<principal>+github-bridge`), and the gateway refuses task creation and pins the reviewer's profile. The reviewer finds work with Board's claim-and-wait through the gateway instead of the event stream. A bridge outage pauses reviews until recovery resumes them, and hosted Board acceptance runs through the deployed bridge.
