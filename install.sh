#!/bin/sh
# Install/build by default; explicit cleanup modes operate only beside source.
set -eu
BERNARD_SOURCE_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
if ! command -v python3 >/dev/null 2>&1; then
    printf '%s\n' 'Bernard 安装失败。请先安装 Python 3.9 或更新版本。' >&2
    exit 1
fi
exec python3 "$BERNARD_SOURCE_ROOT/core/launcher/main.py" --install-script "$@"
