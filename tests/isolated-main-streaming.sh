#!/bin/sh
# Invoke every project import with a fresh environment and explicit private writable roots.
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
root=$(mktemp -d /private/tmp/bernard-stream-test.XXXXXX)
trap 'rm -rf "$root"' EXIT HUP INT TERM
mkdir -p "$root/home" "$root/tmp" "$root/run/config" "$root/run/memory" "$root/run/state" "$root/cache"
exec_env() {
 env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" XDG_CONFIG_HOME="$root/home/config" XDG_CACHE_HOME="$root/cache" XDG_DATA_HOME="$root/home/data" \
 BERNARD_TEST_ROOT="$root" BERNARD_RUN_ROOT="$root/run" BERNARD_AGENT_STATE="$root/run/state" BERNARD_MEM_MEMORY_ROOT="$root/run/memory" \
 BERNARD_CODEX_CONFIG="$root/run/config/codex.json" CODEX_HOME="$root/home/.codex" PI_CODING_AGENT_DIR="$root/home/pi" \
 npm_config_offline=true npm_config_update_notifier=false \
 "$@"
}
# This preflight has no project imports. Every configured path must be inside the fresh root.
exec_env node --input-type=module -e 'import {resolve} from "node:path"; for(const key of ["HOME","TMPDIR","XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_DATA_HOME","BERNARD_RUN_ROOT","BERNARD_AGENT_STATE","BERNARD_MEM_MEMORY_ROOT","BERNARD_CODEX_CONFIG","CODEX_HOME","PI_CODING_AGENT_DIR"]){if(!resolve(process.env[key]).startsWith(process.env.BERNARD_TEST_ROOT+"/"))throw Error("Unisolated path: "+key)}'
cd "$repo"
exec_env "$@"
