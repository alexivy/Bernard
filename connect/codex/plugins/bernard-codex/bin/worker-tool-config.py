"""File-name inspection only; this does not identify effective native scopes.

The branch runtime uses public config/read results instead of this helper.
Never return credentials or modify Codex configuration.
"""
import json
import os
from pathlib import Path
import sys


def tool_scopes(cwd):
    home = Path(os.environ.get('CODEX_HOME', str(Path.home() / '.codex')))
    root = Path(cwd).resolve()
    files = [home / 'config.toml']
    files += [p / '.codex/config.toml' for p in [*reversed(root.parents), root]]
    scopes = {}

    def collect(config):
        for name, server in config.get('mcp_servers', {}).items():
            scopes['mcp_servers.' + json.dumps(name)] = server.get('enabled_tools', [])
        for name, plugin in config.get('plugins', {}).items():
            key = 'plugins.' + json.dumps(name)
            scopes[key] = None
            for server, policy in plugin.get('mcp_servers', {}).items():
                scopes[key + '.mcp_servers.' + json.dumps(server)] = policy.get('enabled_tools', [])
        for profile in config.get('profiles', {}).values():
            collect(profile)

    for file in dict.fromkeys(files):
        if file.is_file():
            import tomllib
            collect(tomllib.loads(file.read_text()))
    return scopes


if __name__ == '__main__':
    try:
        print(json.dumps(tool_scopes(sys.argv[1])))
    except Exception as error:
        print('BERNARD_WORKER_TOOL_CONFIG_FAILED:' + type(error).__name__, file=sys.stderr)
        raise SystemExit(78)
