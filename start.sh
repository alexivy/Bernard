#!/bin/sh
# Resolve code relative to this file; retain the caller's working directory.
set -eu
BERNARD_SOURCE_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec python3 "$BERNARD_SOURCE_ROOT/core/launcher/main.py" "$@"
