#!/bin/sh
set -eu
export PROXY_API_KEY="$(cat /run/secrets/proxy_key)"
exec "$@"
