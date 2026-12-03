# Agents pair their own keys with the bridge and use short session tokens

Status: accepted

The legacy reviewer access key is one shared secret. Every reviewer machine holds the same value, the bridge cannot tell machines apart, and one leak or rotation touches all of them. Now each trusted machine makes its own Ed25519 agent key and pairs the public half with the GitHub bridge. The operator makes a one-use pairing code with `AGENT_ADMIN_SECRET`, which only the bridge's Vercel project and the operator's trusted machine hold. The bridge records the pairing in a private Board channel, the agent registry. For each run of work, the machine signs a fresh challenge and gets a session token from the bridge. The token is valid for 15 minutes and names the machine, its role and its key. The Board gateway and repository access accept the token, pick the Board profile from the role and log the machine name.

We considered three other ways:

- One shared key (the legacy path). It is simple, but it names no machine and cannot be revoked for one machine.
- A bridge variable that lists hashed per-machine keys. Each change needs a Vercel variable edit and a redeploy, and the factory must never change the Vercel project.
- Stateless signed tokens with no registry. Revocation would need a deny list or a short-lived admin action each time, and nothing would show which machines exist.

Key choices:

- Ed25519 agent keys. They are small, fast and in Node without new dependencies. The private key never leaves the machine (0400 in the state directory). The bridge stores only the public key, so a registry leak gives no credential.
- One root secret. The bridge derives the pairing-code key and the session-token key from `AGENT_ADMIN_SECRET` with HKDF-SHA256 and separate labels. The operator sets one variable, and a change of it ends every open code and token at once. The admin bearer is compared in constant time.
- Stateless pairing codes. A code is 60 bits: the roles, a nonce and a 40-bit HMAC over the name, roles, minute and nonce, valid for 10 minutes. The bridge writes the registry record with the Board idempotency ID `pairing-<name>-<minute>-<nonce>`, so a second use of the same code fails as `duplicate_id`. The route rate-limits attempts, so 40 bits is enough for 10 minutes.
- HS256 session tokens signed by the bridge. Only the bridge issues and checks them, so a symmetric key is enough and no Board read happens per request. `@vercel/board` reads a JWT's `exp` and reads `BOARD_TOKEN` again before it, so the reviewer can renew the token in its own process.
- Trust in the registry comes from the record text only. A record counts only when the bridge's own `registry` actor wrote it, as a top-level message in the registry channel. Board lets any principal with label access change labels, so labels are for lookup and display, never for trust. Revocation and rotation edit the record text, which only its author can do.

Consequences:

- Revocation and rotation apply at the next session request, so within 15 minutes. A change of `AGENT_ADMIN_SECRET` ends all tokens and codes at once.
- The operator must close the registry channel to other principals with Board grants (docs/setup.md). Otherwise another principal could read the public keys and labels, although it still could not forge a record.
- The rate limit counts per function instance only, so it is a best-effort limit.
- Hosted acceptance must still prove that Board answers `duplicate_id` for a reused idempotency ID.
- `REVIEWER_ACCESS_KEY` stays as a legacy path until every machine is paired. Then the operator removes the variable.
- `BOARD_TOKEN` now holds a renewed session token in the reviewer's process, under the same named exception as before (`CODING_STANDARDS.md` › Credentials).
