#!/bin/sh
# Interactive, local-only auth helper for throwaway proxy prototype.
set -eu

usage() {
  cat <<'EOF'
Usage: authorize.sh [all|codex|claude]

Starts Docker proxy, then signs in from this terminal.
  all     Codex device login, then Claude browser/manual callback (default)
  codex   Codex device login; no localhost redirect
  claude  Claude browser login; paste final callback URL if prompted

Docker Desktop/Engine must be running. Auth persists in Docker volume.
EOF
}

provider=${1:-all}
case "$provider" in
  -h|--help) usage; exit 0 ;;
  all|codex|claude) ;;
  *) usage >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then
  usage >&2
  exit 2
fi
if [ ! -t 0 ] || [ ! -t 1 ]; then
  echo 'Run this script directly in your terminal; interactive login needs a TTY.' >&2
  exit 1
fi
command -v python3 >/dev/null 2>&1 || { echo 'Python 3 required.' >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo 'Docker required.' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'Start Docker Desktop/Engine, then rerun this script.' >&2; exit 1; }

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
python3 "$script_dir/poc.py" up

if [ "$provider" = all ] || [ "$provider" = codex ]; then
  echo 'Codex: open printed device URL in your browser; enter printed code.'
  python3 "$script_dir/poc.py" login-device codex
fi
if [ "$provider" = all ] || [ "$provider" = claude ]; then
  echo 'Claude: open printed URL in your browser and authorize.'
  echo 'If localhost callback fails, copy final browser URL into terminal prompt.'
  python3 "$script_dir/poc.py" login claude
fi

echo 'Provider model routes confirmed. Inference still needs smoke test.'
python3 "$script_dir/poc.py" models
