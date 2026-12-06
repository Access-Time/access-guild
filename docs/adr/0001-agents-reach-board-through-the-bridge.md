# Agents reach Board only through the bridge, with their own paired keys

Status: accepted. Superseded by [0002](0002-agents-reach-board-with-hub-issued-machine-keys.md) when 0002 is accepted.

A Vercel token cannot be limited to Board: it acts on the whole team. So no agent machine holds a Vercel or Board credential. Agents call the bridge's Board gateway, which forwards only their own task work with the bridge deployment's credential, narrowed to their channel and a profile chosen from their role.

Each machine makes its own Ed25519 key and pairs its public half with the bridge once, with a one-use code that only the operator's trusted machine can make. For each run of work the machine signs a challenge and gets a 15-minute session token. The bridge keeps paired machines in a private Board channel and trusts only records its own actor wrote, never labels.

Rejected: a credential sidecar or a dedicated Vercel account (a broad credential still on the host), one shared key (names no machine, cannot be revoked for one), hashed keys in a Vercel variable (each change needs a redeploy), and stateless tokens with no registry (no revocation, no list of machines).

Consequences: the bridge is in the path of all agent work, so a bridge outage pauses it. Revocation takes effect within 15 minutes. Agents trust only the bridge producer's actor. Nothing here may add a Vercel or Board credential to an agent machine.
