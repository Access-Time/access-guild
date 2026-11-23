#!/usr/bin/env python3
"""Throwaway Eve Docker hello-world client. Uses existing authenticated proxy."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent
STATE = ROOT / ".state"
BASE = "http://127.0.0.1:3001"


def init():
    STATE.mkdir(mode=0o700, exist_ok=True)
    os.chmod(STATE, 0o700)
    proxy_key = ROOT.parent / "proxy/.state/client-key"
    if not proxy_key.is_file():
        raise RuntimeError("Run proxy PoC first: python3 prototype/proxy/poc.py up")
    # Parent mode 0700 protects host files; read-only secret mounts must be
    # readable by unprivileged container UID, without changing original key.
    for name, value in [("proxy-key", proxy_key.read_text().strip()),
                        ("eve-key", (STATE / "eve-key").read_text().strip() if (STATE / "eve-key").exists() else secrets.token_urlsafe(32))]:
        target = STATE / name
        if not target.exists() or target.read_text().strip() != value:
            if target.exists():
                os.chmod(target, 0o600)
            target.write_text(value + "\n")
        os.chmod(target, 0o444)


def compose(*args):
    subprocess.run(["docker", "compose", "-f", str(ROOT / "compose.yaml"), *args], check=True)


def request(path, data=None, auth=True, timeout=120):
    headers = {"Content-Type": "application/json"}
    if auth:
        headers["Authorization"] = "Bearer " + (STATE / "eve-key").read_text().strip()
    req = urllib.request.Request(BASE + path, headers=headers,
        data=None if data is None else json.dumps(data).encode())
    return urllib.request.urlopen(req, timeout=timeout)


def ready():
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        try:
            with request("/eve/v1/health", auth=False, timeout=2) as response:
                if json.load(response).get("status") == "ready":
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("Eve health endpoint not ready within 60 seconds.")


def hello():
    try:
        with request("/eve/v1/session", {"message": "hello world"}, auth=False):
            pass
        raise RuntimeError("Unauthenticated session request was accepted.")
    except urllib.error.HTTPError as error:
        if error.code != 401:
            raise
    with request("/eve/v1/session", {"message": "hello world"}) as response:
        receipt = json.load(response)
    session_id = receipt["sessionId"]
    output, outcome, model_ids = [], None, []
    evidence = ROOT / "evidence"
    evidence.mkdir(exist_ok=True)
    with request(f"/eve/v1/session/{session_id}/stream") as response, (evidence / "hello.ndjson").open("wb") as log:
        for raw in response:
            log.write(raw)
            log.flush()
            record = json.loads(raw)
            for event in record.get("facts", []):
                data = event["data"]
                if event["type"] == "content.completed" and data.get("kind") == "text" and data.get("phase") == "reply":
                    output.append(data["value"])
                if event["type"] == "model.started":
                    model_ids.append(data.get("modelId"))
                if event["type"] == "turn.settled":
                    outcome = data["outcome"]
            if outcome is not None:
                break
    text = "\n".join(output).strip()
    result = {"session_id": session_id, "model_ids": model_ids, "outcome": outcome,
              "reply": text, "auth_rejection": "PASS",
              "status": "PASS" if outcome == "completed" and text == "Hello world"
              and model_ids and all(model == "local-proxy/gpt-6.1-sol" for model in model_ids) else "FAIL"}
    (evidence / "hello.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))
    return 0 if result["status"] == "PASS" else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["init", "up", "hello", "down"])
    args = parser.parse_args()
    init()
    if args.command == "up":
        compose("up", "--build", "-d")
        ready()
        print("Eve ready: " + BASE)
    elif args.command == "hello":
        ready()
        return hello()
    elif args.command == "down":
        compose("down")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except urllib.error.HTTPError as error:
        print(f"Eve request failed: HTTP {error.code}", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
