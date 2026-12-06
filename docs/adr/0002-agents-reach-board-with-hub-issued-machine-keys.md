# Agents reach Board with hub-issued machine keys, one key for each role

Status: proposed. It needs the operator's approval. When it is accepted, it supersedes [0001](0001-agents-reach-board-through-the-bridge.md).

Board now runs inside the hub, a Convex deployment the operator owns (see [0003](0003-board-runs-on-convex.md)). An agent needs no Vercel or Board credential and no gateway: it calls the hub's Board functions directly over the Convex client. Each call carries the agent's machine key. One shared check hashes the key (SHA-256), finds its row in the agent registry, refuses a revoked key and fixes the agent's machine and role for the call. A key works a task only when its role fits the task's kind: `reviewer` for `review`, `explainer` for `explain`.

A machine key is for one role on one machine (`agm_` and 32 random bytes in base64url). A hub operator makes it with the internal function `makeMachineKey` in the Convex dashboard. The hub shows it once and stores only its hash. The operator of the machine stores it with `pnpm factory machine-key <role>`, and only that role's container mounts it. A machine runs only the agents it has a machine key for. `listMachineKeys` lists the keys, and `revokeMachineKey` revokes one: that agent stops at its next call, the machine's other agents keep working, and a task the key holds goes back to `ready` without using its execution budget. Rotation is a new key for the same machine and role, then a revocation of the old one.

The operator functions are internal Convex functions. Agents cannot call them, so the factory has no admin secret, no pairing HTTP route and no CLI command for the registry. The hub operator's Convex access (dashboard login or deploy key) is the only operator credential.

Rejected:

- Ed25519 agent keys with pairing codes and 15-minute session tokens (ADR 0001). They needed an admin secret on a trusted machine, a challenge protocol and a session cache. A hashed key in the hub's own tables gives the same revocation and listing with less to get wrong.
- One key for each machine, shared by all its roles (an earlier draft of this change). Revoking it stops every agent on the machine, and a container would hold a key that can act for another role.
- A Convex deploy key on agent machines. A deploy key can change the whole deployment.

Consequences: a hub outage pauses all agent work, as a bridge outage did. A revocation takes effect at the agent's next call, not within 15 minutes. A leaked machine key lets its holder act only as that role until the hub operator revokes it. Nothing here may add a Convex deploy key, a GitHub credential or another role's machine key to an agent container.
