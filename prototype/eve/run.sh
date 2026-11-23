#!/bin/sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
python3 "$script_dir/poc.py" up
exec python3 "$script_dir/poc.py" hello
