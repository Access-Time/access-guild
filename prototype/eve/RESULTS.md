# Eve hello-world proof

Status: **PASS for requested hello-world slice.**

- Built and started production Eve 1.3.0 inside Node 24 Docker container.
- Real session used `local-proxy/gpt-6.1-sol` through existing authenticated proxy.
- Turn completed with exact reply **Hello world**.
- Anonymous session creation rejected with HTTP 401.
- Restarted Eve container; same session's recorded reply remained readable.
- Independent Standards and Spec source reviews passed. Optional model-identity assertion tightened; broader hard wall-clock timeout remains follow-up.

Evidence: [hello result](evidence/hello.json), [session events](evidence/hello.ndjson), [restart history result](evidence/restart-history.json), [replayed history](evidence/history-after-restart.ndjson).

Run with `./prototype/eve/run.sh`. API is loopback-only at `http://127.0.0.1:3001`. Container remains running. [README](README.md) explains configuration and state.

This does not prove review tools, mutation denial, 30-day pruning, mid-turn crash recovery, Pinggy or GitHub integration. No sandbox configured for this text-only agent. No Git repository exists; prototype retained at stable local path without branch/commit.
