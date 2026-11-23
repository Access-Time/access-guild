# Eve Docker hello-world prototype

Throwaway feasibility slice: actual production Eve server in Docker calling GPT Sol through the existing authenticated CLIProxyAPI container. No GitHub integration, project code execution, or reviewer workflow.

From repository root, with Docker and the proxy PoC running:

```sh
./prototype/eve/run.sh
```

Script runs `python3 prototype/eve/poc.py up` then `hello`. `up` builds pinned dependencies and starts Eve on `http://127.0.0.1:3001`. `hello` verifies anonymous session requests are rejected, creates an authenticated Eve session, consumes its NDJSON events until turn settlement, checks exact `Hello world` reply and expected model identity, and saves synthetic evidence in `evidence/hello.json` and `evidence/hello.ndjson`. To repeat only inference: `python3 prototype/eve/poc.py hello`.

```text
local client -> Eve :3001 -> Docker network -> proxy :8317 -> GPT Sol
                   |
             persistent Eve volume
```

Eve 1.3.0 uses Node 24, `eve build` and `eve start`; custom AI SDK compatible provider routes directly to `http://proxy:8317/v1`, not Vercel AI Gateway or Eve's local-only `chatgpt()` helper. Packages and Node image digest are pinned. Runtime runs as unprivileged `node` user. Default model tools are disabled; no sandbox provider or Docker socket is needed for this text-only turn. Build may report no sandbox provider; hello-world does not need one.

Existing proxy client key is staged into ignored `.state/proxy-key`; separate Eve bearer key generated into `.state/eve-key`. Private state directory uses mode 0700. Files use mode 0444 so unprivileged container can read read-only Compose secrets; no keys enter build context/image or evidence. Provider OAuth credentials remain exclusively in proxy auth volume. Local Docker/host administrators retain access to mounted secrets.

Eve workflow data uses named volume `access-guild-eve-hello-poc_eve-data`. Explicit World-default retention avoids default private-session payload deletion at run end. **This is not the planned exact 30-day cleanup implementation.** Stop without removing history:

```sh
python3 prototype/eve/poc.py down
```

Evidence proves only the exercised hello-world path. Full read-only review tool inventory, denied mutations, spec review, diagnostic retention/pruning, and Pinggy/GitHub integration remain separate gates. No Git repository currently exists, so prototype has stable local files but no captured branch/commit.
