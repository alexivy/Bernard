"""Bernard foreground supervisor. Code lives here; state belongs to caller cwd."""
from pathlib import Path
import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import platform
try:
    import pwd
except ImportError:
    pwd = None
import re
import shutil
import signal
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time
import tarfile
import tomllib
import getpass
import unicodedata
from urllib.request import urlopen
from urllib.parse import urlsplit

SOURCE = Path(__file__).resolve().parents[2]
PLUGIN_VERSIONS = {
    '@earendil-works/pi-coding-agent': '1.10.0',
    '@tintinweb/pi-subagents': '0.26.3',
    'pi-openai-toolkit': '0.25.2',
    'pi-death-loop-guard': '0.1.2',
}

DEFAULT_INSTANCE_NAME = 'Hybrid Super Agent'
INSTANCE_NAME_MAX_LENGTH = 80

INSTANCE_PROFILE_NAME = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$')
BASE_INSTANCE_PROFILE = 'base'
PROFILE_SWITCH_EXIT_CODE = 75
PROFILE_FORBIDDEN_ENV_KEYS = frozenset({
    'BERNARD_WEB_HOST', 'BERNARD_WEB_PORT', 'BERNARD_BRIDGE_PORT', 'BERNARD_WEB_TOKEN',
    'BERNARD_WEBCHAT_PORT', 'BERNARD_WEBCHAT_TOKEN',
    'BERNARD_UPSTREAM_TOKEN', 'BERNARD_MEM_MEMORY_ROOT',
    'BERNARD_CONNECT_BINARY', 'BERNARD_MAIN_HOST', 'BERNARD_EXECUTION_MODE',
})
PROFILE_FORBIDDEN_ENV_PREFIXES = ('BERNARD_FEISHU_', 'BERNARD_IM_')
PROFILE_JSON_OVERLAYS = frozenset({
    'execution-policy.json', 'pi-branch.json', 'model-profiles.json',
    'native-executors.json', 'agents.json', 'mcp.json', 'branch-instances.json', 'remote-runners.json', 'a2a-server.json',
})
PROFILE_NATIVE_TARGETS = {
    'codex/config.toml': ('.codex', 'config.toml'),
    'codex/executor.env': ('.codex', 'executor.env'),
    'claude/settings.json': ('.claude', 'settings.json'),
    'claude/executor.env': ('.claude', 'executor.env'),
    'agy/settings.json': ('.gemini', 'antigravity-cli', 'settings.json'),
    'agy/executor.env': ('.gemini', 'executor.env'),
    'agy/hooks.json': ('.gemini', 'config', 'hooks.json'),
    'agy/mcp_config.json': ('.gemini', 'config', 'mcp_config.json'),
}


def validate_instance_profile_name(name):
    if not isinstance(name, str) or not INSTANCE_PROFILE_NAME.fullmatch(name):
        raise ValueError('profile 名称无效（仅允许字母、数字、点、下划线、连字符，1-64 字符）')
    return name


def instance_profiles_dir(root):
    directory = local(root, 'config', 'profiles')
    if directory.exists() or directory.is_symlink():
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or directory.resolve() != directory:
            raise ValueError('config/profiles 必须是实例内独立目录，不能使用符号链接')
    return directory


def instance_profile_dir(root, profile, *, must_exist=True):
    if profile is None or profile == BASE_INSTANCE_PROFILE:
        return None
    validate_instance_profile_name(profile)
    directory = instance_profiles_dir(root) / profile
    if not directory.exists() and not directory.is_symlink():
        if must_exist:
            raise ValueError('未找到配置预设：' + profile)
        return None
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or directory.resolve() != directory:
        raise ValueError('配置预设目录不能使用符号链接：' + profile)
    return directory


def read_active_profile(root):
    filename = local(root, 'config', 'active-profile')
    if not filename.exists() and not filename.is_symlink():
        return BASE_INSTANCE_PROFILE
    info = filename.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 256:
        raise ValueError('config/active-profile 必须是普通文件')
    raw = filename.read_text(encoding='utf-8').strip()
    if not raw:
        return BASE_INSTANCE_PROFILE
    return validate_instance_profile_name(raw)


def write_active_profile(root, profile):
    name = validate_instance_profile_name(profile or BASE_INSTANCE_PROFILE)
    filename = local(root, 'config', 'active-profile')
    filename.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = filename.with_name(filename.name + '.new')
    tmp.write_text(name + '\n', encoding='utf-8')
    tmp.chmod(0o600)
    tmp.replace(filename)
    return name


def list_instance_profiles(root):
    names = [BASE_INSTANCE_PROFILE]
    directory = instance_profiles_dir(root)
    if directory.is_dir():
        for entry in sorted(directory.iterdir(), key=lambda item: item.name):
            if entry.name == BASE_INSTANCE_PROFILE or not INSTANCE_PROFILE_NAME.fullmatch(entry.name):
                continue
            try:
                info = entry.lstat()
            except OSError:
                continue
            if stat.S_ISDIR(info.st_mode):
                names.append(entry.name)
    return names


def profile_overlay_file(root, filename, profile=None):
    if filename not in PROFILE_JSON_OVERLAYS or not profile or profile == BASE_INSTANCE_PROFILE:
        return None
    directory = instance_profile_dir(root, profile)
    candidate = directory / filename
    if not candidate.exists() and not candidate.is_symlink():
        return None
    info = candidate.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f'profile {profile} 的 {filename} 必须是实例内独立普通文件')
    return candidate


def profile_config_path(root, filename, profile=None):
    return profile_overlay_file(root, filename, profile) or local(root, 'config', filename)


def load_profile_env(root, profile=None):
    base_file = local(root, 'config', '.env')
    base_values = read_env(base_file)
    if not profile or profile == BASE_INSTANCE_PROFILE:
        return base_values
    directory = instance_profile_dir(root, profile)
    overlay_file = directory / '.env'
    if not overlay_file.exists() and not overlay_file.is_symlink():
        return base_values
    info = overlay_file.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        raise ValueError(f'profile {profile} 的 .env 必须是至多 1MiB 的独立普通文件')
    overlay_values = read_env(overlay_file)
    for key in overlay_values:
        if key in PROFILE_FORBIDDEN_ENV_KEYS or key.startswith(PROFILE_FORBIDDEN_ENV_PREFIXES):
            raise ValueError(f'profile {profile} 的 .env 不允许覆盖基础设施配置：{key}')
    return {**base_values, **overlay_values}


def write_env_file(path, values):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lines = [f'{key}={json.dumps(value, ensure_ascii=False)}\n' for key, value in values.items()]
    tmp = path.with_name(path.name + '.new')
    tmp.write_text(''.join(lines), encoding='utf-8')
    tmp.chmod(0o600)
    tmp.replace(path)


def collect_profile_native_overlays(root, profile=None):
    """Validate optional config/profiles/<name>/native/ files without mutating runtime state."""
    if not profile or profile == BASE_INSTANCE_PROFILE:
        return {}
    directory = instance_profile_dir(root, profile)
    native_root = directory / 'native'
    if not native_root.exists() and not native_root.is_symlink():
        return {}
    info = native_root.lstat()
    if not stat.S_ISDIR(info.st_mode) or native_root.resolve() != native_root:
        raise ValueError(f'profile {profile} 的 native 必须是普通目录')
    overlays = {}
    home = root / '.bernard/home'
    fixed_claude = {
        'HOME': home, 'USERPROFILE': home,
        'CODEX_HOME': home / '.codex', 'CLAUDE_CONFIG_DIR': home / '.claude',
        'CLAUDE_SECURESTORAGE_CONFIG_DIR': home / '.claude',
        'XDG_CONFIG_HOME': home / '.config', 'XDG_CACHE_HOME': home / '.cache',
        'XDG_DATA_HOME': home / '.local/share', 'XDG_STATE_HOME': home / '.local/state',
        **{name: root / '.bernard/tmp' for name in ('TMPDIR', 'TMP', 'TEMP')},
    }
    for current, dirnames, filenames in os.walk(native_root, followlinks=False):
        current_path = Path(current)
        for dirname in dirnames:
            sub = current_path / dirname
            if sub.is_symlink():
                raise ValueError(f'profile {profile} 的 native/ 不能包含符号链接：{sub.relative_to(native_root).as_posix()}')
        for filename in filenames:
            filepath = current_path / filename
            rel = filepath.relative_to(native_root).as_posix()
            if rel not in PROFILE_NATIVE_TARGETS:
                raise ValueError(f'profile {profile} 的 native/ 不允许覆盖鉴权或未受管文件：{rel}')
            finfo = filepath.lstat()
            if not stat.S_ISREG(finfo.st_mode) or finfo.st_size > 262144:
                raise ValueError(f'profile {profile} 的 native/{rel} 必须是至多 256KiB 的独立普通文件')
            raw_bytes = filepath.read_bytes()
            try:
                text = raw_bytes.decode('utf-8')
            except UnicodeDecodeError:
                raise ValueError(f'profile {profile} 的 native/{rel} 必须是 UTF-8 文本') from None
            executor = rel.split('/', 1)[0]
            if rel.endswith('/executor.env'):
                parsed = parse_env(text)
                if any(not valid_native_env_key(key, executor) for key in parsed):
                    raise ValueError(f'profile {profile} 的 native/{rel} 包含不允许的环境变量名')
            elif rel == 'codex/config.toml':
                try:
                    import tomllib
                    tomllib.loads(text)
                except ImportError:
                    pass
                except ValueError:
                    raise ValueError(f'profile {profile} 的 native/{rel} TOML 无效') from None
            elif rel.endswith('.json'):
                try:
                    parsed = json.loads(text)
                except ValueError:
                    raise ValueError(f'profile {profile} 的 native/{rel} 不是有效 JSON') from None
                if not isinstance(parsed, dict):
                    raise ValueError(f'profile {profile} 的 native/{rel} 必须是 JSON 对象')
                if rel == 'claude/settings.json' and isinstance(parsed.get('env'), dict):
                    for key, expected in fixed_claude.items():
                        if key in parsed['env'] and parsed['env'][key] != str(expected):
                            raise ValueError(f'profile {profile} 的 native/{rel} 不能更改实例目录：{key}')
            overlays[rel] = raw_bytes
    return overlays


def sync_profile_native_overlays(root, profile=None):
    """Atomically apply profile native/ overlays and restore baseline for cleared targets."""
    overlays = collect_profile_native_overlays(root, profile)
    config_state = local(root, '.bernard', 'config')
    applied_file = config_state / 'native-applied.json'
    base_dir = config_state / 'native-base'
    applied = set()
    if applied_file.is_file() and not applied_file.is_symlink():
        try:
            saved = json.loads(applied_file.read_text(encoding='utf-8'))
            if isinstance(saved, list):
                applied = {item for item in saved if item in PROFILE_NATIVE_TARGETS}
        except ValueError:
            applied = set()
    if not overlays and not applied:
        return
    base_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    next_applied = set()
    for rel, target_parts in PROFILE_NATIVE_TARGETS.items():
        target = local(root, '.bernard', 'home', *target_parts)
        backup_key = rel.replace('/', '__')
        backup_file = base_dir / backup_key
        absent_marker = base_dir / (backup_key + '.absent')
        if rel in overlays:
            if rel not in applied and not backup_file.exists() and not absent_marker.exists():
                if target.is_file() and not target.is_symlink():
                    tmp = backup_file.with_name(backup_file.name + '.new')
                    tmp.write_bytes(target.read_bytes())
                    tmp.chmod(0o600)
                    tmp.replace(backup_file)
                else:
                    absent_marker.write_text('absent\n', encoding='utf-8')
                    absent_marker.chmod(0o600)
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = target.with_name(target.name + '.new')
            tmp.write_bytes(overlays[rel])
            tmp.chmod(0o600)
            tmp.replace(target)
            next_applied.add(rel)
        elif rel in applied:
            if absent_marker.exists():
                target.unlink(missing_ok=True)
                absent_marker.unlink(missing_ok=True)
            elif backup_file.is_file() and not backup_file.is_symlink():
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                tmp = target.with_name(target.name + '.new')
                tmp.write_bytes(backup_file.read_bytes())
                tmp.chmod(0o600)
                tmp.replace(target)
                backup_file.unlink(missing_ok=True)
    if next_applied:
        save_json(applied_file, sorted(next_applied))
    else:
        applied_file.unlink(missing_ok=True)


def summarize_instance_profile(root, profile, source=SOURCE):
    try:
        values = load_profile_env(root, profile)
        branch_path = pi_branch_file(root, profile)
        branch = read_pi_branch(root, profile) if branch_path.exists() or branch_path.is_symlink() else None
        models = role_models(values, branch)
        policy = execution_policy(root, source, profile)
        main_provider = models['main'].get('PROVIDER', '')
        return {
            'name': profile,
            'valid': True,
            'main_model': models['main']['MODEL'],
            'main_api': f'{main_provider}/oauth' if main_provider else models['main']['API'],
            'main_thinking': models['main']['THINKING'],
            'default_executor': policy['default_executor'],
            'allowed_branch_executors': policy['allowed_branch_executors'],
        }
    except Exception as error:
        return {'name': profile, 'valid': False, 'error': str(error)}


def project_active_profile(root, values, branch, policy, profile, source=SOURCE):
    active = profile or BASE_INSTANCE_PROFILE
    models = role_models(values, branch)
    main_provider = models['main'].get('PROVIDER', '')
    available = [summarize_instance_profile(root, name, source) for name in list_instance_profiles(root)]
    save_json(local(root, '.bernard', 'agent', 'active-profile.json'), {
        'version': 1,
        'active_profile': active,
        'main_model': models['main']['MODEL'],
        'main_api': f'{main_provider}/oauth' if main_provider else models['main']['API'],
        'main_thinking': models['main']['THINKING'],
        'default_executor': policy['default_executor'],
        'allowed_branch_executors': policy['allowed_branch_executors'],
        'available_profiles': available,
    })


def instance_name(values):
    """Return the normalized display-only name shared by every runtime projection."""
    if 'BERNARD_INSTANCE_NAME' not in values:
        return DEFAULT_INSTANCE_NAME
    raw = values['BERNARD_INSTANCE_NAME']
    if any(unicodedata.category(char) in ('Cc', 'Cf', 'Zl', 'Zp') for char in raw):
        raise ValueError('BERNARD_INSTANCE_NAME 必须为 1 到 80 个字符的单行显示名，且不能包含控制或格式字符')
    value = raw.strip()
    if not value or len(value) > INSTANCE_NAME_MAX_LENGTH:
        raise ValueError('BERNARD_INSTANCE_NAME 必须为 1 到 80 个字符的单行显示名，且不能包含控制或格式字符')
    return value


def read_env(filename):
    """Parse values without sourcing a shell, expansion, or command execution."""
    return parse_env(filename.read_text(encoding='utf-8'))


def env_lines(content):
    # Physical records are CRLF, LF or CR, never Unicode separators inside values.
    return re.findall(r'[^\r\n]*(?:\r\n|\r|\n|$)', content)[:-1]


def parse_env(content):
    """Shared/native env grammar: JSON double quotes, literal single quotes, no expansion."""
    values = {}
    for number, raw in enumerate(env_lines(content.removeprefix('\ufeff')), 1):
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        match = re.fullmatch(r'(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)', line)
        if not match:
            raise ValueError(f'.env 第 {number} 行格式错误')
        key, value = match.groups()
        if key in values:
            raise ValueError(f'.env 配置重复：{key}')
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                raise ValueError(f'.env 第 {number} 行双引号未正确闭合') from None
            if not isinstance(value, str):
                raise ValueError(f'.env 第 {number} 行必须是字符串')
        elif value.startswith("'"):
            if len(value) < 2 or not value.endswith("'"):
                raise ValueError(f'.env 第 {number} 行单引号未正确闭合')
            value = value[1:-1]
        else:
            value = re.split(r'\s+#', value, maxsplit=1)[0].strip()
        if '\x00' in value or '\n' in value or '\r' in value:
            raise ValueError(f'.env 不支持多行配置：{key}')
        values[key] = value
    return values


def im_catalog(source=SOURCE):
    return json.loads((source / 'core/config/im-platforms.json').read_text())


def im_prefix(name):
    # Keep existing Feishu settings usable; new channels have a dedicated
    # namespace so MAX cannot collide with MAX_ACTIVE_BRANCHES / MAX_OUTPUT_TOKENS.
    return 'BERNARD_FEISHU_' if name == 'feishu' else 'BERNARD_IM_' + name.upper() + '_'


def im_owner_key(name):
    return im_prefix(name) + ('OWNER_OPEN_ID' if name in ('feishu', 'lark') else 'OWNER_ID')


def channel_configs(values, source=SOURCE):
    channels = []
    for name, meta in im_catalog(source).items():
        prefix = im_prefix(name)
        enabled = values.get(prefix + 'ENABLED', 'false')
        if enabled not in ('true', 'false'):
            raise ValueError(prefix + 'ENABLED 必须为 true 或 false')
        if enabled != 'true':
            continue
        options = {**meta.get('defaults', {})}
        extra = json.loads(values.get(prefix + 'OPTIONS') or '{}')
        if not isinstance(extra, dict):
            raise ValueError(prefix + 'OPTIONS 必须为选项对象')
        options.update(extra)
        for field in meta['fields']:
            if values.get(prefix + field.upper()):
                options[field] = values[prefix + field.upper()]
        owner = values.get(im_owner_key(name), '')
        route = values.get(prefix + 'ROUTE', '')
        if name == 'feishu':
            route = route or ('feishu:' + values['BERNARD_FEISHU_CHAT_ID'] if values.get('BERNARD_FEISHU_CHAT_ID') else '')
            if options.get('encrypt_key'):
                options['port'] = str(positive(values, 'BERNARD_FEISHU_WEBHOOK_PORT', 8080, 65535)) if not options.get('port') else options['port']
        required = meta['required']
        if name == 'wecom' and options.get('mode') != 'websocket':
            required = ['corp_id','corp_secret','agent_id','callback_token','callback_aes_key']
        for field in required:
            if not options.get(field):
                raise ValueError('启用 ' + name + ' 需要 ' + prefix + field.upper())
        if not owner or any(c in owner for c in ',*\r\n'):
            raise ValueError(name + ' 缺少已绑定的本人 ID；请执行 start.sh --setup-im')
        if not route.startswith(name + ':') or '\n' in route or '\r' in route:
            raise ValueError(name + ' 缺少精确会话路由；请执行 start.sh --setup-im')
        options['allow_from'] = owner
        channels.append({'type': name, 'options': options, 'route': route, 'owner': owner})
    return channels


def toml_value(value):
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (str, int, float)):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    if isinstance(value, list):
        return '[' + ', '.join(toml_value(item) for item in value) + ']'
    if isinstance(value, dict):
        return '{' + ', '.join(json.dumps(key) + ' = ' + toml_value(item) for key, item in value.items()) + '}'
    raise ValueError('不支持的 IM 配置类型')


def platform_toml(name, options):
    return '\n[[projects.platforms]]\ntype = ' + toml_value(name) + '\n[projects.platforms.options]\n' + ''.join(toml_value(key) + ' = ' + toml_value(value) + '\n' for key, value in options.items())


def runtime_platform_options(item, root):
    options = dict(item['options'])
    if item['type'] == 'weixin':
        options['state_dir'] = str(local(root, '.bernard', 'connect', 'im-state', 'weixin'))
    return options


def write_im_env(root, updates, expected, source=SOURCE):
    """Keep non-IM text intact and collect wizard-managed IM values at the end."""
    filename = local(root, 'config', '.env')
    if filename.read_text() != expected:
        raise ValueError('.env 在设置期间已被修改；凭据已保存在运行目录，重试即可，不覆盖新编辑')
    values = read_env(filename)
    values.update(updates)
    prefixes = tuple(im_prefix(name) for name in im_catalog(source))
    base = []
    in_block = False
    for line in expected.splitlines():
        if line.strip() == '# BEGIN BERNARD IM':
            in_block = True
            continue
        if line.strip() == '# END BERNARD IM':
            in_block = False
            continue
        match = re.match(r'(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=', line.strip())
        if match and match.group(1).startswith(prefixes):
            continue
        if in_block and not match:
            continue
        base.append(line)
    tail = ['# BEGIN BERNARD IM', '# 接入配置由 --setup-im 引导维护']
    for name, meta in im_catalog(source).items():
        keys = sorted(key for key in values if key.startswith(im_prefix(name)))
        if keys:
            tail.extend(['', '# ' + meta['label']])
            tail.extend(key + '=' + json.dumps(values[key], ensure_ascii=False) for key in keys)
    tail.append('# END BERNARD IM')
    content = '\n'.join(base).rstrip() + '\n\n' + '\n'.join(tail) + '\n'
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', prefix='.env.im-', dir=filename.parent, delete=False) as output:
            temporary = Path(output.name)
            os.chmod(temporary, 0o600)
            output.write(content)
        if filename.read_text() != expected:
            raise ValueError('.env 在设置期间已被修改，未覆盖')
        temporary.replace(filename)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def setup_im(root, values, selected='menu', source=SOURCE):
    catalog = im_catalog(source)
    if selected == 'menu':
        print('选择接入渠道（不支持扫码的渠道会引导填写官方凭据）：')
        names = list(catalog)
        for index, name in enumerate(names, 1):
            print(str(index) + '. ' + catalog[name]['label'] + ' (' + name + ')')
        print('输入 -渠道名 可停用；0 退出。')
        selected = input('渠道编号或名称：').strip().lower()
        if selected == '0':
            return
        if selected.isdigit() and 1 <= int(selected) <= len(names):
            selected = names[int(selected)-1]
    disable = selected.startswith('-')
    name = selected.lstrip('-')
    if name not in catalog:
        raise ValueError('未知 IM 渠道：' + name)
    state = local(root, '.bernard')
    state.mkdir(exist_ok=True, mode=0o700)
    with local(root, '.bernard', 'launcher.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('请先停止此运行目录的 Bernard，再配置接入') from None
        expected = local(root, 'config', '.env').read_text()
        values = read_env(local(root, 'config', '.env'))
        if disable:
            write_im_env(root, {im_prefix(name)+'ENABLED':'false'}, expected, source)
            print('已停用 ' + name + '；其余配置和渠道不变。')
            return
        binary = Path(values.get('BERNARD_CONNECT_BINARY') or connect_binary(source))
        if not binary.is_absolute():
            binary = root / binary
        if not binary.is_file():
            raise ValueError('请先执行源码目录 install.sh 完成安装')
        env = environment(root, values, source)
        for folder in ('home', 'tmp', 'cache', 'logs', 'im-pending'):
            local(root, '.bernard', folder).mkdir(parents=True, exist_ok=True, mode=0o700)
        pending = local(root, '.bernard', 'im-pending', name + '.json')
        options = {**catalog[name].get('defaults', {})}
        if pending.is_file():
            options.update(json.loads(pending.read_text())['options'])
        options.update(json.loads(values.get(im_prefix(name)+'OPTIONS') or '{}'))
        for field in catalog[name]['fields']:
            if values.get(im_prefix(name)+field.upper()):
                options[field] = values[im_prefix(name)+field.upper()]
        with tempfile.TemporaryDirectory(prefix='im-setup-', dir=state) as folder:
            folder = Path(folder)
            config = folder / 'connect.toml'
            wrapper = folder / 'pair-agent'
            helper = source / 'core/launcher/im-pairing.py'
            wrapper.write_text('#!/bin/sh\nexec ' + shell_quote(sys.executable) + ' ' + shell_quote(str(helper)) + ' rpc "$@"\n')
            wrapper.chmod(0o700)
            def configuration(current, hooks=''):
                return 'data_dir = ' + toml_value(str(folder/'data')) + '\n[log]\nlevel = "error"\n' + hooks + '\n[[projects]]\nname = "bernard"\nreply_footer = false\nshow_context_indicator = false\n[projects.agent]\ntype = "pi"\n[projects.agent.options]\ntransport = "rpc"\nwork_dir = ' + toml_value(str(root)) + '\ncmd = ' + toml_value(str(wrapper)) + platform_toml(name, current) + '\n[display]\nmode = "compact"\nthinking_messages = false\ntool_messages = false\n'
            required = catalog[name]['required']
            if catalog[name].get('qr') and not all(options.get(key) for key in required):
                mode = input('回车使用原版扫码；输入 manual 手填已有机器人凭据：').strip().lower()
                if mode != 'manual':
                    config.write_text(configuration(options));config.chmod(0o600)
                    subprocess.run([str(binary), catalog[name]['qr'], 'setup', '--config', str(config), '--project', 'bernard', '--qr-image', str(folder/'qr.png')], cwd=root, env=env, check=True)
                    parsed_toml = tomllib.loads(config.read_text(encoding='utf-8'))
                    platforms = [p for proj in parsed_toml.get('projects', []) if isinstance(proj, dict) and proj.get('name') == 'bernard' for p in proj.get('platforms', []) if isinstance(p, dict)]
                    created = next(item for item in reversed(platforms) if item.get('type') in catalog)
                    name = created['type']
                    options.update(created.get('options') or {})
                    pending = local(root, '.bernard', 'im-pending', name + '.json')
                    save_json(pending, {'type': name, 'options': options})
            if name == 'wecom':
                options['mode'] = input('企业微信模式 websocket / callback [websocket]：').strip() or 'websocket'
            required = catalog[name]['required']
            if name == 'wecom' and options.get('mode') != 'websocket':
                required = ['corp_id','corp_secret','agent_id','callback_token','callback_aes_key']
            for key in required:
                if not options.get(key):
                    prompt = catalog[name]['label'] + ' ' + key + '：'
                    options[key] = (getpass.getpass(prompt) if any(part in key for part in ('token','secret','aes_key')) else input(prompt)).strip()
                    if not options[key]:
                        raise ValueError(key + ' 不能为空')
            if input('是否填写代理、回调端口等高级选项？[y/N]：').strip().lower() == 'y':
                for key in catalog[name]['fields']:
                    if key in required or key == 'mode':
                        continue
                    secret = any(part in key for part in ('token','secret','key'))
                    value = (getpass.getpass(key + '（留空保持）：') if secret else input(key + '（留空保持）：')).strip()
                    if value:
                        options[key] = value
            if name != 'wecom':
                options.update(catalog[name].get('defaults', {}))
            if name == 'weixin':
                options['state_dir'] = str(local(root, '.bernard', 'connect', 'im-state', 'weixin'))
            save_json(pending, {'type': name, 'options': options})
            code, result_file = 'bernard-' + secrets.token_urlsafe(18), folder/'paired.json'
            hook = shell_quote(sys.executable) + ' ' + shell_quote(str(helper)) + ' hook'
            hooks = '\n[[hooks]]\nevent = "message.received"\ntype = "command"\nasync = false\ncommand = ' + toml_value(hook) + '\n'
            pairing_options = {**options, 'allow_from':'*'}
            config.write_text(configuration(pairing_options, hooks));config.chmod(0o600)
            pair_env = {**env, 'BERNARD_PAIR_CODE':code, 'BERNARD_PAIR_RESULT':str(result_file), 'BERNARD_PAIR_PLATFORM':name}
            print('请在 ' + catalog[name]['label'] + ' 中给机器人私聊发送以下一次性绑定码（10分钟内有效）：\n' + code, flush=True)
            log = local(root, '.bernard', 'logs', 'im-setup.log')
            with log.open('ab') as output:
                log.chmod(0o600)
                child = subprocess.Popen([str(binary), '--config', str(config)], cwd=root, env=pair_env, stdin=subprocess.DEVNULL, stdout=output, stderr=output, start_new_session=True)
                try:
                    deadline = time.monotonic() + 600
                    while not result_file.is_file():
                        if child.poll() is not None:
                            raise ValueError('渠道连接退出；检查运行目录 .bernard/logs/im-setup.log，凭据已保留，可重试')
                        if time.monotonic() > deadline:
                            raise ValueError('等待绑定码超时；凭据已保留，重新执行 --setup-im 即可')
                        time.sleep(.2)
                    paired = json.loads(result_file.read_text())
                    if paired.get('platform') != name or not paired.get('owner') or not paired.get('route','').startswith(name+':'):
                        raise ValueError('绑定回执无效')
                    options.pop('allow_from', None)
                    options.pop('state_dir', None)
                    updates = {im_prefix(name)+'ENABLED':'true', im_prefix(name)+'ROUTE':paired['route'], im_owner_key(name):paired['owner'], im_prefix(name)+'OPTIONS':json.dumps(options, ensure_ascii=False)}
                    for key in catalog[name]['fields']:
                        if isinstance(options.get(key), str):
                            updates[im_prefix(name)+key.upper()] = options[key]
                    if name == 'feishu':
                        updates['BERNARD_FEISHU_CHAT_ID'] = paired['route'].split(':')[1]
                    write_im_env(root, updates, expected, source)
                    print('已绑定本人和会话，配置已写入 config/.env 末尾。填写模型后可 --check 并启动。')
                finally:
                    if child.poll() is None:
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGTERM)
                        try:
                            child.wait(timeout=8)
                        except subprocess.TimeoutExpired:
                            with contextlib.suppress(ProcessLookupError):
                                os.killpg(child.pid, signal.SIGKILL)
                            child.wait()


def positive(values, key, default, maximum=None):
    raw = values.get(key, str(default))
    if not re.fullmatch(r'[0-9]+', raw) or int(raw) < 1 or (maximum and int(raw) > maximum):
        raise ValueError(f'{key} 必须是有效正整数')
    return int(raw)


MODEL_ROLES = ('MAIN', 'BRANCH')
MODEL_APIS = ('openai-responses', 'openai-completions', 'anthropic-messages', 'google-generative-ai', 'google-interactions')
BUILTIN_OAUTH_PROVIDERS = {
    'google-ai-ultra': {
        'api': 'google-interactions',
        'contextWindow': 1048576,
        'maxTokens': 65536,
        'thinkingLevelMap': {
            'off': None, 'minimal': 'minimal', 'low': 'low', 'medium': 'medium',
            'high': 'high', 'xhigh': 'xhigh', 'max': None,
        },
        'inputLimits': {
            'maxRequestBytes': 104857600,
            'images': {
                'maxPerRequest': 3600,
                'resize': {'maxWidth': 2000, 'maxHeight': 2000, 'maxBytes': 4718592, 'jpegQuality': 80},
            },
        },
    }
}
MODEL_DEFAULTS = {'PROVIDER': '', 'BASE_URL': '', 'MODEL': '', 'API_KEY': '', 'API': 'openai-responses',
                  'THINKING': 'low', 'CONTEXT_WINDOW': '128000', 'MAX_OUTPUT_TOKENS': '16384'}
# Pi branch settings live in config/pi-branch.json; .env holds no BRANCH keys.
PI_BRANCH_MODEL_FIELDS = {'PROVIDER': 'provider', 'BASE_URL': 'base_url', 'API_KEY': 'api_key', 'MODEL': 'model', 'API': 'api',
                          'THINKING': 'thinking', 'CONTEXT_WINDOW': 'context_window', 'MAX_OUTPUT_TOKENS': 'max_output_tokens'}
PI_BRANCH_LIMIT_FIELDS = {'heap_mb': 192, 'image_budget': {}}
PI_BRANCH_OPTIONAL_FIELDS = ('semantic_batch',)
PI_BRANCH_LEGACY_ENV = re.compile(r'BERNARD_(?:BRANCH_(?:PROVIDER|BASE_URL|API_KEY|MODEL|API|THINKING|CONTEXT_WINDOW|MAX_OUTPUT_TOKENS)|PI_BRANCH_HEAP_MB|PI_IMAGE_BUDGET_JSON|PI_SEMANTIC_BATCH_CONFIG_JSON)')


def normalize_provider_value(value):
    raw = (value or '').strip()
    return '' if raw.lower() == 'custom' else raw


def role_provider(role, model):
    provider = model.get('PROVIDER', '')
    return provider if provider in BUILTIN_OAUTH_PROVIDERS else ('bernard' if role == 'main' else 'bernard-' + role)


def installed_builtin_oauth_models(source, provider):
    catalog = source / 'node_modules/@earendil-works/pi-ai/dist/providers/data' / (provider + '.json')
    if not catalog.is_file():
        return None
    try:
        data = json.loads(catalog.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    ids = set()
    if isinstance(data, dict):
        for group in data.values():
            if isinstance(group, dict):
                for entry in group.values():
                    if isinstance(entry, dict) and isinstance(entry.get('id'), str):
                        ids.add(entry['id'])
    return ids


def build_pi_models_config(source, models, providers):
    config = {}
    builtin_catalogs = {}
    for role, model in models.items():
        provider = providers[role]
        builtin_provider = model.get('PROVIDER', '')
        if not builtin_provider:
            config[provider] = {
                'baseUrl': model['BASE_URL'],
                'apiKey': '$BERNARD_' + role.upper() + '_MODEL_API_KEY',
                'api': model['API'],
                **({'authHeader': True} if model['API'] == 'google-interactions' else {}),
                'models': [{'id': model['MODEL'], 'name': model['MODEL'], 'reasoning': True,
                            'input': ['text', 'image'], 'contextWindow': positive(model, 'CONTEXT_WINDOW', 128000),
                            'maxTokens': positive(model, 'MAX_OUTPUT_TOKENS', 16384),
                            **({'compat': {'supportsDeveloperRole': False}}
                               if model['API'] == 'openai-responses' and urlsplit(model['BASE_URL']).hostname == 'api.deepseek.com' else {}),
                            'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0}}],
            }
            continue
        if builtin_provider not in builtin_catalogs:
            builtin_catalogs[builtin_provider] = installed_builtin_oauth_models(source, builtin_provider)
        catalog_ids = builtin_catalogs[builtin_provider]
        if catalog_ids is None or model['MODEL'] in catalog_ids:
            continue
        spec = BUILTIN_OAUTH_PROVIDERS[builtin_provider]
        bucket = config.setdefault(provider, {'models': []})
        if any(entry['id'] == model['MODEL'] for entry in bucket['models']):
            continue
        entry = {
            'id': model['MODEL'],
            'name': model['MODEL'],
            'api': spec['api'],
            'reasoning': True,
            'input': ['text', 'image'],
            'contextWindow': spec['contextWindow'],
            'maxTokens': spec['maxTokens'],
            'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0},
        }
        if 'thinkingLevelMap' in spec:
            entry['thinkingLevelMap'] = spec['thinkingLevelMap']
        if 'inputLimits' in spec:
            entry['inputLimits'] = spec['inputLimits']
        bucket['models'].append(entry)
    return {'providers': config}


def validate_llm_proxy_url(proxy):
    text = (proxy or '').strip()
    if not text:
        return ''
    try:
        address = urlsplit(text)
        if address.scheme not in ('http', 'https') or not address.hostname or address.path not in ('', '/') or address.query or address.fragment:
            raise ValueError()
        address.port
    except ValueError:
        raise ValueError('BERNARD_LLM_PROXY 必须为空或有效的 HTTP/HTTPS 代理地址') from None
    return text


def shared_model(values, role):
    model = {key: values.get('BERNARD_' + role + '_' + key) or values.get('BERNARD_' + key) or default
             for key, default in MODEL_DEFAULTS.items()}
    explicit = values.get('BERNARD_' + role + '_PROVIDER', '').strip()
    model['PROVIDER'] = normalize_provider_value(explicit) if explicit else normalize_provider_value(values.get('BERNARD_PROVIDER', ''))
    if model['PROVIDER'] in BUILTIN_OAUTH_PROVIDERS:
        model['API'] = BUILTIN_OAUTH_PROVIDERS[model['PROVIDER']]['api']
    return model


def pi_branch_file(root, profile=None):
    return profile_config_path(root, 'pi-branch.json', profile)


def read_pi_branch(root, profile=None):
    filename = pi_branch_file(root, profile)
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 65536:
        raise ValueError('config/pi-branch.json 必须是至多64KiB的普通文件')
    if filename.stat().st_mode & 0o077:
        raise ValueError('config/pi-branch.json 含 API Key，权限必须为 0600')
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        raise ValueError('config/pi-branch.json 不是有效 JSON') from None
    allowed = set(PI_BRANCH_MODEL_FIELDS.values()) | set(PI_BRANCH_LIMIT_FIELDS) | set(PI_BRANCH_OPTIONAL_FIELDS)
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError('config/pi-branch.json 只允许字段：' + '、'.join(sorted(allowed)))
    return data


def ensure_pi_branch(root, values):
    """Create the Pi branch file once from the shared model settings."""
    filename = pi_branch_file(root)
    if filename.exists() or filename.is_symlink():
        return False
    model = shared_model(values, 'BRANCH')
    if model.get('PROVIDER'):
        data = {'provider': model['PROVIDER'], 'model': model['MODEL'], 'thinking': model['THINKING']}
    else:
        data = {field: int(model[key]) if key in ('CONTEXT_WINDOW', 'MAX_OUTPUT_TOKENS') and re.fullmatch(r'[0-9]+', model[key]) else model[key]
                for key, field in PI_BRANCH_MODEL_FIELDS.items() if key != 'PROVIDER'}
    data.update(PI_BRANCH_LIMIT_FIELDS)
    local(root, 'config').mkdir(exist_ok=True, mode=0o700)
    with filename.open('x', encoding='utf-8') as output:
        filename.chmod(0o600)
        output.write(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    return True


def pi_branch_model(data):
    model = {key: str(data[field]) if data.get(field) not in (None, '') else MODEL_DEFAULTS[key]
             for key, field in PI_BRANCH_MODEL_FIELDS.items()}
    model['PROVIDER'] = normalize_provider_value(model['PROVIDER'])
    if model['PROVIDER'] in BUILTIN_OAUTH_PROVIDERS:
        model['API'] = BUILTIN_OAUTH_PROVIDERS[model['PROVIDER']]['api']
    return model


def role_models(values, branch=None):
    """Main from .env; the Pi branch from config/pi-branch.json."""
    models = {role.lower(): shared_model(values, role) for role in MODEL_ROLES if role != 'BRANCH'}
    models['branch'] = pi_branch_model(branch) if branch is not None else shared_model(values, 'BRANCH')
    return {role.lower(): models[role.lower()] for role in MODEL_ROLES}


PROFILE_ID = re.compile(r'[a-z][a-z0-9_-]{0,63}')
PROFILE_SECRET = re.compile(r'(?:api[_-]?key|token|secret|password|cookie|private[_-]?key|credential)', re.I)
PROFILE_REASONING = {
    'pi-subagents-sdk': {'off', 'minimal', 'low', 'medium', 'high', 'xhigh'},
    'codex-cli': {'minimal', 'low', 'medium', 'high', 'xhigh'},
    'antigravity-cli': {'low', 'medium', 'high', 'xhigh', 'max'},
}


def canonical_digest(value):
    body = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(body.encode()).hexdigest()


def reject_profile_secrets(value):
    if isinstance(value, list):
        for item in value:
            reject_profile_secrets(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            if PROFILE_SECRET.search(str(key)):
                raise ValueError('model-profiles.json 不允许秘密字段')
            reject_profile_secrets(item)


def read_model_profile_source(root, profile=None):
    filename = profile_config_path(root, 'model-profiles.json', profile)
    if filename.parent.is_symlink():
        raise ValueError('config/model-profiles.json 父目录不能是符号链接')
    if not filename.exists():
        return {'version': 1, 'defaults': {}, 'profiles': {}}
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 262144:
        raise ValueError('config/model-profiles.json 必须是至多256KiB的普通文件')
    try:
        return json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        raise ValueError('config/model-profiles.json 不是有效 JSON') from None


def profile_reasoning(executor, value):
    value = {} if value is None else value
    if not isinstance(value, dict):
        raise ValueError('model-profiles.json reasoning 不支持')
    if executor in PROFILE_REASONING:
        if set(value) - {'level'} or value.get('level', 'medium') not in PROFILE_REASONING[executor]:
            raise ValueError('model-profiles.json reasoning 不支持')
        level = value.get('level', 'medium')
        native = ({'thinkingLevel': level} if executor == 'pi-subagents-sdk'
                  else {'thoughtLevel': level} if executor == 'antigravity-cli'
                  else {'reasoningEffort': level})
        return {'level': level}, native
    if executor == 'claude-code':
        if set(value) - {'mode', 'effort', 'budget_tokens'}:
            raise ValueError('model-profiles.json reasoning 不支持')
        mode, effort = value.get('mode', 'adaptive'), value.get('effort', 'medium')
        if mode not in ('adaptive', 'enabled', 'disabled') or effort not in ('low', 'medium', 'high', 'xhigh', 'max'):
            raise ValueError('model-profiles.json reasoning 不支持')
        if mode == 'enabled' and (not isinstance(value.get('budget_tokens'), int) or value['budget_tokens'] < 1):
            raise ValueError('model-profiles.json enabled reasoning 需要正整数 budget_tokens')
        if mode != 'enabled' and 'budget_tokens' in value:
            raise ValueError('model-profiles.json 仅 enabled reasoning 接受 budget_tokens')
        normalized = {'mode': mode, 'effort': effort, **({'budget_tokens': value['budget_tokens']} if mode == 'enabled' else {})}
        thinking = {'type': mode, **({'budgetTokens': value['budget_tokens']} if mode == 'enabled' else {})}
        return normalized, {'thinking': thinking, 'effort': effort}
    raise ValueError('model-profiles.json executor 不支持')


def model_profiles(root, values, branch, profile=None):
    data = read_model_profile_source(root, profile)
    reject_profile_secrets(data)
    if not isinstance(data, dict) or set(data) != {'version', 'defaults', 'profiles'} or data.get('version') != 1 or not isinstance(data['defaults'], dict) or not isinstance(data['profiles'], dict):
        raise ValueError('model-profiles.json schema 不支持')
    profiles = {}
    allowed_connections = {'pi-subagents-sdk': re.compile(r'pi:(?:main|branch)$'),
                           'codex-cli': re.compile(r'native:codex-cli$'),
                           'claude-code': re.compile(r'native:claude-code$'),
                           'antigravity-cli': re.compile(r'native:antigravity-cli$')}
    for profile_id, raw in data['profiles'].items():
        if not PROFILE_ID.fullmatch(profile_id) or not isinstance(raw, dict) or set(raw) - {'executor', 'connection_ref', 'model', 'reasoning'}:
            raise ValueError('model-profiles.json profile 不支持')
        executor = {'pi': 'pi-subagents-sdk', 'codex': 'codex-cli', 'claude': 'claude-code', 'agy': 'antigravity-cli'}.get(raw.get('executor'), raw.get('executor'))
        connection, model = raw.get('connection_ref'), raw.get('model')
        if executor not in allowed_connections or not isinstance(connection, str) or not allowed_connections[executor].fullmatch(connection) or not isinstance(model, str) or not model.strip() or len(model) > 512:
            raise ValueError('model-profiles.json profile 不支持')
        reasoning, _native = profile_reasoning(executor, raw.get('reasoning'))
        body = {'executor': executor, 'connection_ref': connection, 'model': model, 'reasoning': reasoning}
        profiles[profile_id] = {**body, 'profile_digest': canonical_digest(body)}
    defaults = {}
    for scope, profile_id in data['defaults'].items():
        if not re.fullmatch(r'branch:(?:pi-subagents-sdk|codex-cli|claude-code|antigravity-cli)', scope) or profile_id not in profiles:
            raise ValueError('model-profiles.json defaults 不支持')
        defaults[scope] = profile_id
    models = role_models(values, branch)
    shadow = {role: {'executor': 'pi-subagents-sdk', 'connection_ref': 'pi:' + role,
                     'model': model['MODEL'], 'requested_reasoning': {'level': model['THINKING']},
                     'normalized_reasoning': {'level': model['THINKING']},
                     'resolved_native_reasoning': {'thinkingLevel': model['THINKING']},
                     'effective_reasoning': 'unknown', 'source_chain': ['legacy:' + ('config/pi-branch.json' if role == 'branch' else 'config/.env')]}
              for role, model in models.items()}
    body = {'version': 1, 'schema_version': 1, 'defaults': defaults, 'profiles': profiles, 'shadow': shadow}
    return {**body, 'catalog_digest': canonical_digest(body)}


def validate(values, branch=None, *, branch_only=False):
    instance_name(values)
    if values.get('BERNARD_MAIN_HOST', 'broker') != 'broker':
        raise ValueError('原版 pi-connect 接入要求 BERNARD_MAIN_HOST=broker；旧分叉托管模式不再用于统一启动')
    if values.get('BERNARD_EXECUTION_MODE', 'auto') not in ('auto', 'direct', 'termux', 'docker', 'wsl', 'vm'):
        raise ValueError('BERNARD_EXECUTION_MODE 不支持')
    channels = []
    if branch_only:
        upstream = values.get('BERNARD_UPSTREAM_TOKEN', '')
        if not upstream or not re.fullmatch(r'[\x21-\x7e]{24,256}', upstream):
            raise ValueError('--branch-only 模式要求在 config/.env 中配置 BERNARD_UPSTREAM_TOKEN（24 到 256 个非空白 ASCII 字符）')
    else:
        channels = channel_configs(values)
        if channels:
            required = ['BERNARD_WEB_TOKEN']
            for key in required:
                if not values.get(key) or 'your-' in values[key]:
                    raise ValueError(f'请在运行目录 config/.env 中配置 {key}')
        elif not values.get('BERNARD_WEBCHAT_TOKEN') or 'your-' in values['BERNARD_WEBCHAT_TOKEN']:
            raise ValueError('未配置 IM 渠道时默认以 Webchat 模式运行，请在运行目录 config/.env 中配置 BERNARD_WEBCHAT_TOKEN（start.sh --init 新建配置时会自动生成，或执行 start.sh --setup-im 接入 IM）')
        upstream = values.get('BERNARD_UPSTREAM_TOKEN', '')
        if upstream and not re.fullmatch(r'[\x21-\x7e]{24,256}', upstream):
            raise ValueError('BERNARD_UPSTREAM_TOKEN 必须为 24 到 256 个非空白 ASCII 字符')
    legacy = sorted(key for key in values if PI_BRANCH_LEGACY_ENV.fullmatch(key))
    if legacy:
        raise ValueError('Pi branch 配置已移到 config/pi-branch.json，请从 config/.env 删除：' + '、'.join(legacy))
    for role, model in role_models(values, branch).items():
        in_file = role == 'branch' and branch is not None
        # Name the field where the user actually edits it.
        name = (lambda key: 'config/pi-branch.json 的 ' + PI_BRANCH_MODEL_FIELDS[key]) if in_file else (lambda key: 'BERNARD_' + role.upper() + '_' + key)
        provider = model.get('PROVIDER', '').strip()
        if provider:
            if provider not in BUILTIN_OAUTH_PROVIDERS:
                raise ValueError(name('PROVIDER') + ' 不支持；当前内置 OAuth 提供方仅支持：' + '、'.join(BUILTIN_OAUTH_PROVIDERS))
            if not model['MODEL'] or 'your-' in model['MODEL']:
                raise ValueError(f'请配置 {name("MODEL")}' if in_file else f'请在运行目录 config/.env 中配置 {name("MODEL")} 或公共 BERNARD_MODEL')
            if '/' in model['MODEL']:
                raise ValueError(f'{name("MODEL")} 在使用内置 OAuth 提供方 {provider} 时只需填写模型 ID，不要包含 /')
            if model['THINKING'] not in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh'):
                raise ValueError(name('THINKING') + ' 不支持')
            continue
        for key in ('BASE_URL', 'MODEL'):
            if not model[key] or 'your-' in model[key]:
                raise ValueError(f'请配置 {name(key)}' if in_file else f'请在运行目录 config/.env 中配置 {name(key)} 或公共 BERNARD_{key}')
        url = urlsplit(model['BASE_URL'])
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            raise ValueError(name('BASE_URL') + ' 必须是无内嵌凭据的 HTTP(S) 地址')
        if model['API'] not in MODEL_APIS:
            raise ValueError(name('API') + ' 不支持')
        if model['THINKING'] not in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh'):
            raise ValueError(name('THINKING') + ' 不支持')
        window = positive(model, 'CONTEXT_WINDOW', 128000)
        if positive(model, 'MAX_OUTPUT_TOKENS', 16384) >= window:
            raise ValueError(name('MAX_OUTPUT_TOKENS') + ' 输出 token 上限必须小于上下文窗口')
    validate_llm_proxy_url(values.get('BERNARD_LLM_PROXY', ''))
    ports = [positive(values, key, default, 65535) for key, default in (
        ('BERNARD_WEB_PORT', 9820), ('BERNARD_BRIDGE_PORT', 9810))] + list(ui_ports(values).values())
    if len(set(ports)) != len(ports):
        raise ValueError('Web、bridge 与 Webchat 端口不能相同')
    positive(values, 'BERNARD_MAX_ACTIVE_BRANCHES', 3)
    main_context_ratios(values)
    main_steer_window(values)
    if branch is not None:
        pi_branch_limits(branch)


INIT_TOKENS = ('BERNARD_WEB_TOKEN', 'BERNARD_WEBCHAT_TOKEN', 'BERNARD_UPSTREAM_TOKEN')
UI_SERVICES = {'webchat': ('BERNARD_WEBCHAT_TOKEN', 'BERNARD_WEBCHAT_PORT', 9840)}


def ui_ports(values):
    """Webchat reads its own token from config/.env; only the port matters here."""
    ports = {}
    for name, (token_key, port_key, default) in UI_SERVICES.items():
        token = values.get(token_key, '')
        if token and not re.fullmatch(r'[\x21-\x7e]{24,256}', token):
            raise ValueError(token_key + ' 必须为 24 到 256 个非空白 ASCII 字符')
        ports[name] = positive(values, port_key, default, 65535)
    return ports


BRANCH_INSTANCE_ID = re.compile(r'[a-z][a-z0-9_-]{0,47}')
BRANCH_INSTANCE_ENV = re.compile(r'[A-Z][A-Z0-9_]{1,63}')


def derive_branch_run_root(sock):
    path = Path(sock)
    if len(path.parts) >= 4 and path.parts[-3:] == ('.bernard', 'agent', 'broker.sock'):
        return str(path.parent.parent.parent)
    return None


def branch_instances_config(root, profile=None):
    """Validate optional config/branch-instances.json describing domain Bernard branch instances."""
    filename = profile_config_path(root, 'branch-instances.json', profile)
    if filename.parent.is_symlink():
        raise ValueError('config/branch-instances.json 父目录不能是符号链接')
    if not filename.exists() and not filename.is_symlink():
        return {'instances': []}
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 262144:
        raise ValueError('config/branch-instances.json 必须是至多256KiB的普通文件')
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        raise ValueError('config/branch-instances.json 不是有效 JSON') from None
    if not isinstance(data, dict) or set(data) - {'instances'} or not isinstance(data.get('instances'), list):
        raise ValueError('config/branch-instances.json 必须是仅含 instances 数组的对象')
    if len(data['instances']) > 64:
        raise ValueError('config/branch-instances.json 最多声明 64 个分支实例')
    seen_ids, seen_sockets, seen_autostart_roots, normalized = set(), set(), set(), []
    own_root = str(root.resolve())
    own_socket = str((root / '.bernard/agent/broker.sock').resolve())
    allowed_fields = {'id', 'responsibility', 'enabled', 'autostart', 'run_root', 'transport', 'auth_token_env', 'max_inflight', 'max_delegation_depth'}
    for item in data['instances']:
        if not isinstance(item, dict) or set(item) - allowed_fields:
            raise ValueError('config/branch-instances.json 实例项含未知字段')
        inst_id = item.get('id')
        if not isinstance(inst_id, str) or not BRANCH_INSTANCE_ID.fullmatch(inst_id) or inst_id in seen_ids:
            raise ValueError('config/branch-instances.json 实例 id 无效或重复')
        seen_ids.add(inst_id)
        responsibility = item.get('responsibility')
        if not isinstance(responsibility, str) or not responsibility.strip() or len(responsibility) > 1024:
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 缺少有效 responsibility')
        enabled = item.get('enabled', True)
        if not isinstance(enabled, bool):
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 enabled 必须为布尔值')
        autostart = item.get('autostart', False)
        if not isinstance(autostart, bool):
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 autostart 必须为布尔值')
        transport = item.get('transport')
        if not isinstance(transport, dict) or set(transport) != {'type', 'socket'} or transport.get('type') != 'unix_socket':
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 仅支持 unix_socket 传输')
        sock = transport.get('socket')
        if not isinstance(sock, str) or not os.path.isabs(sock) or '\x00' in sock or len(sock) > 256:
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 socket 必须是绝对路径')
        resolved_sock = str(Path(sock).resolve())
        if resolved_sock == own_socket or resolved_sock in seen_sockets:
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 socket 不能指向自身或重复')
        seen_sockets.add(resolved_sock)
        run_root = item.get('run_root')
        if run_root is not None:
            if not isinstance(run_root, str) or not os.path.isabs(run_root) or '\x00' in run_root or len(run_root) > 256:
                raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 run_root 必须是绝对路径')
            resolved_run_root = str(Path(run_root).resolve())
            if resolved_run_root == own_root:
                raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 run_root 不能指向自身')
        elif autostart:
            run_root = derive_branch_run_root(sock)
            if run_root is None:
                raise ValueError(f'config/branch-instances.json 实例 {inst_id} 开启 autostart 时须指定 run_root（或使用默认 /.bernard/agent/broker.sock 路径）')
            resolved_run_root = str(Path(run_root).resolve())
            if resolved_run_root == own_root:
                raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 run_root 不能指向自身')
        else:
            resolved_run_root = None
        if autostart:
            if resolved_run_root in seen_autostart_roots:
                raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 autostart run_root 重复')
            seen_autostart_roots.add(resolved_run_root)
        auth_env = item.get('auth_token_env')
        if not isinstance(auth_env, str) or not BRANCH_INSTANCE_ENV.fullmatch(auth_env):
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 auth_token_env 格式无效')
        max_inflight = item.get('max_inflight', 4)
        if type(max_inflight) is not int or not 1 <= max_inflight <= 64:
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 max_inflight 须为 1..64 整数')
        max_depth = item.get('max_delegation_depth', 4)
        if type(max_depth) is not int or not 1 <= max_depth <= 16:
            raise ValueError(f'config/branch-instances.json 实例 {inst_id} 的 max_delegation_depth 须为 1..16 整数')
        entry = {
            'id': inst_id, 'responsibility': responsibility.strip(), 'enabled': enabled,
            'transport': {'type': 'unix_socket', 'socket': sock}, 'auth_token_env': auth_env,
            'max_inflight': max_inflight, 'max_delegation_depth': max_depth,
        }
        if 'autostart' in item:
            entry['autostart'] = autostart
        if run_root is not None:
            entry['run_root'] = run_root
        normalized.append(entry)
    return {'instances': normalized}


A2A_PEER_ID = re.compile(r'^[A-Za-z0-9._-]{1,64}$')


def a2a_server_config(root, values=None, profile=None):
    """Validate optional config/a2a-server.json describing the inbound A2A server gateway."""
    filename = profile_config_path(root, 'a2a-server.json', profile)
    if filename.parent.is_symlink():
        raise ValueError('config/a2a-server.json 父目录不能是符号链接')
    default_cfg = {'enabled': False, 'host': '127.0.0.1', 'port': 9845, 'sync_wait_ms': 30000, 'peers': [], 'agent_card': {}}
    if not filename.exists() and not filename.is_symlink():
        return default_cfg
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 262144:
        raise ValueError('config/a2a-server.json 必须是至多256KiB的普通文件')
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        raise ValueError('config/a2a-server.json 不是有效 JSON') from None
    allowed_root = {'enabled', 'host', 'port', 'sync_wait_ms', 'peers', 'agent_card'}
    if not isinstance(data, dict) or set(data) - allowed_root:
        raise ValueError('config/a2a-server.json 含未知字段或格式无效')
    enabled = data.get('enabled', False)
    if not isinstance(enabled, bool):
        raise ValueError('config/a2a-server.json 的 enabled 必须为布尔值')
    host = data.get('host', '127.0.0.1')
    if not isinstance(host, str) or not host.strip() or len(host) > 128:
        raise ValueError('config/a2a-server.json 的 host 无效')
    port = data.get('port', 9845)
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('config/a2a-server.json 的 port 须为 1..65535 整数')
    sync_wait_ms = data.get('sync_wait_ms', 30000)
    if type(sync_wait_ms) is not int or not 0 <= sync_wait_ms <= 300000:
        raise ValueError('config/a2a-server.json 的 sync_wait_ms 须为 0..300000 整数')
    agent_card = data.get('agent_card', {})
    if not isinstance(agent_card, dict):
        raise ValueError('config/a2a-server.json 的 agent_card 必须为对象')
    raw_peers = data.get('peers', [])
    if not isinstance(raw_peers, list) or len(raw_peers) > 64:
        raise ValueError('config/a2a-server.json 的 peers 须为至多 64 项的数组')
    if enabled and not raw_peers:
        raise ValueError('config/a2a-server.json 启用时至少需要配置 1 个 peer')
    seen_ids, peers = set(), []
    env_lookup = {**os.environ, **(values or {})}
    for idx, item in enumerate(raw_peers):
        if not isinstance(item, dict) or set(item) - {'id', 'name', 'token', 'token_env'}:
            raise ValueError(f'config/a2a-server.json peers[{idx}] 含未知字段')
        peer_id = item.get('id')
        if not isinstance(peer_id, str) or not A2A_PEER_ID.fullmatch(peer_id) or peer_id in seen_ids:
            raise ValueError(f'config/a2a-server.json peers[{idx}].id 无效或重复')
        seen_ids.add(peer_id)
        peer_name = item.get('name', peer_id)
        if not isinstance(peer_name, str) or not peer_name.strip() or len(peer_name) > 120:
            raise ValueError(f'config/a2a-server.json peers[{idx}].name 无效')
        token = item.get('token')
        token_env = item.get('token_env')
        resolved_token = ''
        if isinstance(token, str) and token.strip():
            resolved_token = token.strip()
        elif isinstance(token_env, str) and token_env.strip():
            if not BRANCH_INSTANCE_ENV.fullmatch(token_env.strip()):
                raise ValueError(f'config/a2a-server.json peers[{idx}].token_env 格式无效')
            resolved_token = str(env_lookup.get(token_env.strip(), '')).strip()
            if enabled and not resolved_token:
                raise ValueError(f'config/a2a-server.json peers[{idx}] 缺少环境变量 {token_env.strip()}')
        elif enabled:
            raise ValueError(f'config/a2a-server.json peers[{idx}] 必须提供 token 或 token_env')
        if enabled and len(resolved_token) < 16:
            raise ValueError(f'config/a2a-server.json peers[{idx}] 的 Bearer token 长度至少 16 位')
        peers.append({'id': peer_id, 'name': peer_name.strip(), 'token': resolved_token})
    return {
        'enabled': enabled,
        'host': host.strip(),
        'port': port,
        'sync_wait_ms': sync_wait_ms,
        'agent_card': agent_card,
        'peers': peers,
    }


REMOTE_EXECUTOR_TYPES = frozenset({'codex-cli', 'claude-code', 'antigravity-cli', 'pi-subagents-sdk'})
REMOTE_WORKSPACE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')


def remote_runners_config(root, profile=None):
    """Validate optional config/remote-runners.json describing standalone remote bare-executor runners."""
    filename = profile_config_path(root, 'remote-runners.json', profile)
    if filename.parent.is_symlink():
        raise ValueError('config/remote-runners.json 父目录不能是符号链接')
    if not filename.exists() and not filename.is_symlink():
        return {'runners': []}
    info = filename.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 512 * 1024:
        raise ValueError('config/remote-runners.json 必须是至多512KiB的普通文件')
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise ValueError('config/remote-runners.json 不是有效 JSON') from None
    if not isinstance(data, dict) or set(data) != {'runners'} or not isinstance(data['runners'], list):
        raise ValueError('config/remote-runners.json 必须是仅含 runners 数组的对象')
    if len(data['runners']) > 64:
        raise ValueError('config/remote-runners.json 最多声明 64 个远端 runner')
    allowed_fields = {
        'id', 'enabled', 'description', 'url', 'auth_token', 'auth_token_env', 'auth_token_file',
        'executors', 'workspaces', 'max_inflight', 'memory_read', 'review',
    }
    seen_ids = set()
    normalized = []
    for item in data['runners']:
        if not isinstance(item, dict) or set(item) - allowed_fields:
            raise ValueError('config/remote-runners.json runner 项含未知字段')
        rid = item.get('id')
        if not isinstance(rid, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,63}', rid) or rid in seen_ids:
            raise ValueError('config/remote-runners.json runner id 无效或重复')
        seen_ids.add(rid)
        enabled = item.get('enabled', True)
        if type(enabled) is not bool:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 enabled 必须为布尔值')
        desc = item.get('description', '')
        if not isinstance(desc, str) or len(desc) > 1024 or '\0' in desc:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 description 无效')
        raw_url = item.get('url')
        if not isinstance(raw_url, str) or not raw_url.strip() or len(raw_url) > 2048 or any(c in raw_url for c in '\0\r\n'):
            raise ValueError(f'config/remote-runners.json runner {rid} 的 url 无效')
        parsed = urlsplit(raw_url.strip())
        if parsed.scheme != 'http' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 url 必须为不含凭据与查询参数的 http 地址')
        auth_fields = [k for k in ('auth_token', 'auth_token_env', 'auth_token_file') if k in item]
        if len(auth_fields) != 1:
            raise ValueError(f'config/remote-runners.json runner {rid} 必须且仅可配置一种鉴权方式（auth_token_env / auth_token_file / auth_token）')
        auth_entry = {}
        if 'auth_token' in item:
            tok = item['auth_token']
            if not isinstance(tok, str) or len(tok) < 16 or any(c in tok for c in '\0\r\n'):
                raise ValueError(f'config/remote-runners.json runner {rid} 的 auth_token 至少 16 字符')
            auth_entry['auth_token'] = tok
        elif 'auth_token_env' in item:
            env_key = item['auth_token_env']
            if not isinstance(env_key, str) or not re.fullmatch(r'[A-Z0-9_]{2,128}', env_key):
                raise ValueError(f'config/remote-runners.json runner {rid} 的 auth_token_env 格式无效')
            auth_entry['auth_token_env'] = env_key
        else:
            tok_file = item['auth_token_file']
            if not isinstance(tok_file, str) or not os.path.isabs(tok_file) or '\0' in tok_file:
                raise ValueError(f'config/remote-runners.json runner {rid} 的 auth_token_file 必须是绝对路径')
            auth_entry['auth_token_file'] = tok_file
        executors = item.get('executors')
        if not isinstance(executors, list) or not executors or len(executors) > 16 or any(not isinstance(ex, str) or ex not in REMOTE_EXECUTOR_TYPES for ex in executors):
            raise ValueError(f'config/remote-runners.json runner {rid} 的 executors 须为非空合法执行器数组')
        workspaces = item.get('workspaces', [])
        if not isinstance(workspaces, list) or len(workspaces) > 128 or any(not isinstance(w, str) or not REMOTE_WORKSPACE_RE.fullmatch(w) or '..' in w for w in workspaces):
            raise ValueError(f'config/remote-runners.json runner {rid} 的 workspaces 须为合法项目名数组')
        max_inflight = item.get('max_inflight', 8)
        if type(max_inflight) is not int or not 1 <= max_inflight <= 64:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 max_inflight 须为 1..64 整数')
        memory_read = item.get('memory_read', False)
        if type(memory_read) is not bool:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 memory_read 必须为布尔值')
        review = item.get('review')
        if review is not None and type(review) is not bool:
            raise ValueError(f'config/remote-runners.json runner {rid} 的 review 必须为布尔值')
        entry = {
            'id': rid, 'enabled': enabled, 'description': desc.strip(),
            'url': raw_url.strip().rstrip('/'), **auth_entry,
            'executors': list(dict.fromkeys(executors)),
            'workspaces': list(dict.fromkeys(workspaces)),
            'max_inflight': max_inflight,
            'memory_read': memory_read,
        }
        if review is not None:
            entry['review'] = review
        normalized.append(entry)
    return {'runners': normalized}


def local(root, *parts):
    path = root.joinpath(*parts)
    if root != path.resolve() and root not in path.resolve().parents:
        raise ValueError('运行目录内的路径不能通过符号链接指向外部：' + str(path))
    return path


def native_profiles(root, create=False):
    """Keep native configuration roots instance-owned; never follow state links."""
    profiles = {name: root / '.bernard' / 'home' / directory
                for name, directory in (('codex', '.codex'), ('claude', '.claude'), ('agy', '.gemini'))}
    home = root / '.bernard/home'
    directories = [root / '.bernard', home, *profiles.values(),
                   profiles['agy'] / 'antigravity-cli', profiles['agy'] / 'config',
                   root / '.bernard/tmp',
                   home / '.config', home / '.cache', home / '.local', home / '.local/share', home / '.local/state']
    files = [(profiles['codex'] / name) for name in ('config.toml', 'auth.json')]
    if profiles['codex'].is_dir():
        files.extend(profiles['codex'].glob('*.config.toml'))
    files.extend(profiles['claude'] / name for name in ('settings.json', '.claude.json', '.credentials.json'))
    files.extend([profiles['agy'] / 'antigravity-cli' / 'settings.json',
                  profiles['agy'] / 'config' / 'hooks.json',
                  profiles['agy'] / 'config' / 'mcp_config.json'])
    # Check every target before creating anything or opening a configuration.
    for filename, directory in [(item, True) for item in directories] + [(item, False) for item in files]:
        try:
            info = filename.lstat()
        except FileNotFoundError:
            continue
        valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
        if not valid:
            raise ValueError('原生配置必须是实例内独立目录或普通文件，不能使用链接：' + str(filename))
    claude_settings = profiles['claude'] / 'settings.json'
    if claude_settings.is_file():
        try:
            settings = json.loads(claude_settings.read_text(encoding='utf-8'))
        except ValueError:
            settings = None  # The native CLI owns all other schema validation.
        fixed = {'HOME':home, 'USERPROFILE':home, 'CODEX_HOME':profiles['codex'],
                 'CLAUDE_CONFIG_DIR':profiles['claude'], 'CLAUDE_SECURESTORAGE_CONFIG_DIR':profiles['claude'],
                 'XDG_CONFIG_HOME':home / '.config', 'XDG_CACHE_HOME':home / '.cache',
                 'XDG_DATA_HOME':home / '.local/share', 'XDG_STATE_HOME':home / '.local/state',
                 **{name:root / '.bernard/tmp' for name in ('TMPDIR', 'TMP', 'TEMP')}}
        if isinstance(settings, dict) and isinstance(settings.get('env'), dict):
            for name, expected in fixed.items():
                if name in settings['env'] and settings['env'][name] != str(expected):
                    raise ValueError('Claude 原生 env 不能更改实例目录：' + name)
    if create:
        for directory in directories:
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        defaults = {profiles['codex'] / 'config.toml': 'cli_auth_credentials_store = "file"\n',
                    profiles['claude'] / 'settings.json': '{}\n',
                    profiles['agy'] / 'antigravity-cli' / 'settings.json': '{}\n'}
        for filename, content in defaults.items():
            try:
                with filename.open('x', encoding='utf-8') as output:
                    output.write(content)
                filename.chmod(0o600)
            except FileExistsError:
                pass
    return profiles


NATIVE_ENV_PREFIXES = ('CODEX_', 'CLAUDE_', 'AGY_', 'ANTIGRAVITY_', 'ANTHROPIC_', 'OPENAI_', 'AWS_', 'AZURE_',
                       'BEDROCK_', 'VERTEX_', 'GOOGLE_', 'GEMINI_', 'GCLOUD_', 'CLOUD_ML_', 'CLOUDSDK_')
NATIVE_AUTH_ENV = {'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
                   'AWS_SESSION_TOKEN', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE',
                   'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_CONFIG'}
NATIVE_PROXY_ENV = {'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy',
                    'all_proxy', 'no_proxy'}


def native_model_env_keys(root):
    profile = native_profiles(root)['codex']
    names = set()
    def collect(value):
        if isinstance(value, dict):
            if isinstance(value.get('env_key'), str):
                names.add(value['env_key'])
            if isinstance(value.get('env_http_headers'), dict):
                names.update(item for item in value['env_http_headers'].values() if isinstance(item, str))
            if isinstance(value.get('env_vars'), list):
                names.update(item for item in value['env_vars'] if isinstance(item, str))
            if isinstance(value.get('bearer_token_env_var'), str):
                names.add(value['bearer_token_env_var'])
            for item in value.values():
                collect(item)
        elif isinstance(value, list):
            for item in value:
                collect(item)
    for filename in [profile / 'config.toml', *profile.glob('*.config.toml')]:
        if not filename.is_file():
            continue
        content = filename.read_text(encoding='utf-8')
        if not re.search(r'\b(?:env_(?:key|http_headers|vars)|bearer_token_env_var)\b', content):
            continue
        try:
            import tomllib
        except ImportError:
            raise ValueError('解析 Codex 原生环境变量引用需要 Python 3.11 或更新版本') from None
        try:
            collect(tomllib.loads(content))
        except ValueError:
            raise ValueError('Codex 原生配置 TOML 无效：' + str(filename)) from None
    if any(not valid_native_env_key(name, 'codex') for name in names):
        raise ValueError('原生环境变量引用不能使用运行目录或进程控制变量')
    return names


def native_env_file(root):
    filename = local(root, 'config', '.env')
    if filename.exists() or filename.is_symlink():
        info = filename.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('原生凭据配置必须是实例内独立普通文件：' + str(filename))
    return filename


def valid_native_env_key(name, executor):
    if executor == 'claude':
        return name == 'BERNARD_CLAUDE_EXECUTABLE'
    if executor == 'agy' and name == 'BERNARD_AGY_EXECUTABLE':
        return True
    return (bool(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name))
            and name.upper() not in {'HOME', 'USERPROFILE', 'PATH', 'TMPDIR', 'TMP', 'TEMP',
                'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'CODEX_HOME',
                'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'}
            and not name.upper().startswith(('XDG_', 'BERNARD_', 'PI_', 'TADA_'))
            and name.upper() not in {key.upper() for key in NATIVE_PROXY_ENV})


def native_executor_values(root, executor):
    filename = native_profiles(root)[executor] / 'executor.env'
    try:
        info = filename.lstat()
    except FileNotFoundError:
        return {}
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise ValueError('native_executor_env_must_be_private')
    values = read_env(filename)
    if any(not valid_native_env_key(name, executor) for name in values):
        raise ValueError('native_executor_env_invalid')
    return values


def _read_native_executor_section(root, executor, profile=None):
    filename = profile_config_path(root, 'native-executors.json', profile)
    if not filename.exists():
        return {}, None
    try:
        sections = json.loads(filename.read_text(encoding='utf-8'))
    except (ValueError, UnicodeError):
        raise ValueError('native_executor_options_invalid: configuration is not valid JSON') from None
    if not isinstance(sections, dict) or any(not isinstance(value, dict) for value in sections.values()):
        raise ValueError('native_executor_options_invalid: configuration must contain objects')
    return sections.get(executor, {}), filename.stat()


def native_executor_proxy(root, executor='codex-cli', profile=None):
    section, _info = _read_native_executor_section(root, executor, profile)
    if not section:
        return {}
    proxy = section.get('proxy', {})
    if not isinstance(proxy, dict) or any(name not in NATIVE_PROXY_ENV or not isinstance(value, str)
                                          or any(char in value for char in '\0\r\n')
                                          for name, value in proxy.items()):
        raise ValueError('native_executor_options_invalid: proxy must contain only standard proxy strings')
    if executor == 'antigravity-cli' and any(k.upper() in {'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'} and v.strip() for k, v in proxy.items()):
        existing = [item.strip() for item in (proxy.get('NO_PROXY') or proxy.get('no_proxy') or '').split(',') if item.strip()]
        merged = ','.join(dict.fromkeys([*existing, '127.0.0.1', 'localhost', '::1']))
        return {**proxy, 'NO_PROXY': merged, 'no_proxy': merged}
    return proxy


def agy_shared_keyring_enabled(root, profile=None):
    section, _ = _read_native_executor_section(root, 'antigravity-cli', profile)
    return section.get('allowSharedOsKeyring') is True


def _ensure_private_dir(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        path.mkdir(mode=0o700)
        return
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError('agy_keyring_home_unsafe')


def _ensure_managed_symlink(link_path, target_path):
    target_str = str(target_path)
    try:
        info = link_path.lstat()
    except FileNotFoundError:
        link_path.symlink_to(target_str)
        return
    if not stat.S_ISLNK(info.st_mode):
        raise ValueError('agy_keyring_home_unsafe')
    if os.readlink(link_path) == target_str:
        return
    link_path.unlink()
    link_path.symlink_to(target_str)


def prepare_agy_shared_keyring_home(root, host_home=None):
    base = root.resolve()
    raw_home = host_home if host_home is not None else (pwd.getpwuid(os.getuid()).pw_dir if pwd else '')
    if not raw_home or not Path(raw_home).is_absolute():
        raise ValueError('agy_shared_os_keyring_unavailable')
    keychains = Path(raw_home).resolve() / 'Library' / 'Keychains'
    try:
        info = keychains.lstat()
    except FileNotFoundError:
        raise ValueError('agy_shared_os_keyring_unavailable') from None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise ValueError('agy_shared_os_keyring_unavailable')
    real_keychains = keychains.resolve()
    if real_keychains == base or base in real_keychains.parents:
        raise ValueError('agy_shared_os_keyring_unavailable')
    agy_home = base / '.bernard' / 'agy-keyring-home'
    _ensure_private_dir(agy_home)
    _ensure_private_dir(agy_home / 'Library')
    _ensure_managed_symlink(agy_home / '.gemini', base / '.bernard' / 'home' / '.gemini')
    _ensure_managed_symlink(agy_home / 'Library' / 'Keychains', real_keychains)
    return agy_home


def cleanup_agy_shared_keyring_home(root):
    link_path = root.resolve() / '.bernard' / 'agy-keyring-home' / 'Library' / 'Keychains'
    try:
        if link_path.is_symlink():
            link_path.unlink()
    except OSError:
        pass


def native_codex_proxy(root):
    return native_executor_proxy(root, 'codex-cli')


def pi_agent_dir(root, profile=None):
    active = validate_instance_profile_name(profile) if profile else BASE_INSTANCE_PROFILE
    return local(root, '.bernard', 'pi', 'profiles', active)


def ensure_pi_agent_dir(root, profile=None, *, create=False):
    active = validate_instance_profile_name(profile) if profile else BASE_INSTANCE_PROFILE
    chain = [local(root, '.bernard', 'pi'), local(root, '.bernard', 'pi', 'profiles'),
             local(root, '.bernard', 'pi', 'profiles', active)]
    for directory in chain:
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise ValueError('Pi 状态目录必须是实例内独立目录，不能使用链接：' + str(directory))
    if create:
        for directory in chain:
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    return chain[-1]


def check_pi_oauth_credentials(root, models, profile=None):
    needed = sorted({model['PROVIDER'] for model in models.values() if model.get('PROVIDER') in BUILTIN_OAUTH_PROVIDERS})
    if not needed:
        return
    active = validate_instance_profile_name(profile) if profile else BASE_INSTANCE_PROFILE
    pi_dir = ensure_pi_agent_dir(root, active, create=False)
    auth_file = pi_dir / 'auth.json'
    if auth_file.is_symlink():
        raise ValueError('Pi 凭据文件不能是符号链接：' + str(auth_file))
    data = {}
    if auth_file.is_file():
        info = auth_file.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Pi 凭据文件必须是独立普通文件：' + str(auth_file))
        try:
            parsed = json.loads(auth_file.read_text(encoding='utf-8'))
            if not isinstance(parsed, dict):
                raise ValueError()
            data = parsed
        except ValueError:
            raise ValueError('Pi 凭据文件不是有效 JSON：' + str(auth_file)) from None
    for provider in needed:
        entry = data.get(provider)
        if not isinstance(entry, dict) or entry.get('type') != 'oauth' or not (entry.get('refresh') or entry.get('access')):
            raise ValueError(f'未登录 profile {active} 的 Pi 内置提供方 {provider}；请先执行 start.sh --profile {active} --native pi -- auth login {provider}')


def native_environment(root, values, executor, source=SOURCE, profile=None):
    if executor not in ('codex', 'claude', 'agy', 'pi'):
        raise ValueError('未知原生执行器：' + executor)
    native_env_file(root)
    env = environment(root, values, source, profile=profile)
    profiles = native_profiles(root)
    for name in list(env):
        upper = name.upper()
        if (upper in NATIVE_PROXY_ENV or upper.startswith((*NATIVE_ENV_PREFIXES, 'TADA_')) or upper in NATIVE_AUTH_ENV
                or upper in {'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BERNARD_LLM_PROXY', 'BERNARD_UPSTREAM_TOKEN'}
                or re.fullmatch(r'BERNARD_(?:(?:MAIN_|ROUTER_|BRANCH_|A2A_)?(?:PROVIDER|MODEL|BASE_URL|API|THINKING|CONTEXT_WINDOW|MAX_OUTPUT_TOKENS)(?:_.*)?|API_KEY)', upper)):
            env.pop(name)
    home = root / '.bernard/home'
    env.update(CODEX_HOME=str(profiles['codex']), CLAUDE_CONFIG_DIR=str(profiles['claude']),
               XDG_CONFIG_HOME=str(home / '.config'), XDG_CACHE_HOME=str(home / '.cache'),
               XDG_DATA_HOME=str(home / '.local/share'), XDG_STATE_HOME=str(home / '.local/state'))
    for name in ('BERNARD_MAIN_HISTORY_TOKEN', 'BERNARD_MAIN_INGRESS_TOKEN', 'BERNARD_A2A_INGRESS_TOKEN', 'BERNARD_UPSTREAM_TOKEN', 'TADA_MAIN_MODEL', 'TADA_WORKER_MODEL',
                 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'):
        env.pop(name, None)
    for item in branch_instances_config(root)['instances']:
        env.pop(item['auth_token_env'], None)
    for item in remote_runners_config(root, profile)['runners']:
        if 'auth_token_env' in item:
            env.pop(item['auth_token_env'], None)
    # Native providers and MCP servers can name credential variables. Only an explicit
    # instance value is forwarded; an inherited host value never becomes fallback.
    dedicated = {} if executor == 'pi' else native_executor_values(root, executor)
    for kind in ('codex', 'claude', 'agy'):
        for name in native_executor_values(root, kind):
            if (name != 'BERNARD_CLAUDE_EXECUTABLE' or executor != 'claude') and (name != 'BERNARD_AGY_EXECUTABLE' or executor != 'agy'):
                env.pop(name, None)
    if executor != 'claude':
        env.pop('BERNARD_CLAUDE_EXECUTABLE', None)
    if executor != 'agy':
        env.pop('BERNARD_AGY_EXECUTABLE', None)
    for name in native_model_env_keys(root):
        env.pop(name, None)
        if executor == 'codex':
            if name in dedicated and name in values and dedicated[name] != values[name]:
                raise ValueError('native_executor_env_source_conflict:' + name)
            if name in dedicated or name in values:
                env[name] = dedicated.get(name, values.get(name))
    if executor == 'codex':
        env.update(native_executor_proxy(root, 'codex-cli', profile))
    elif executor == 'agy':
        for name, value in dedicated.items():
            env[name] = value
        env.update(native_executor_proxy(root, 'antigravity-cli', profile))
        env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true'
        if platform.system() == 'Darwin' and agy_shared_keyring_enabled(root, profile):
            agy_home = prepare_agy_shared_keyring_home(root)
            env['HOME'] = str(agy_home)
            env['USERPROFILE'] = str(agy_home)
        else:
            cleanup_agy_shared_keyring_home(root)
    elif executor == 'pi':
        pi_dir = pi_agent_dir(root, profile)
        env['PI_CODING_AGENT_DIR'] = str(pi_dir)
        env['PI_CODING_AGENT_SESSION_DIR'] = str(local(root, '.bernard', 'pi', 'sessions'))
        env.pop('PI_OFFLINE', None)
        proxy = validate_llm_proxy_url(values.get('BERNARD_LLM_PROXY', ''))
        if proxy:
            env.update(NODE_USE_ENV_PROXY='1', HTTP_PROXY=proxy, HTTPS_PROXY=proxy,
                       http_proxy=proxy, https_proxy=proxy,
                       NO_PROXY='127.0.0.1,localhost,::1', no_proxy='127.0.0.1,localhost,::1')
        elif os.environ.get('NODE_USE_ENV_PROXY') == '1':
            env['NODE_USE_ENV_PROXY'] = '1'
            has_proxy = False
            for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy'):
                if key in os.environ:
                    env[key] = os.environ[key]
                    if key.upper() in ('HTTP_PROXY', 'HTTPS_PROXY') and os.environ[key].strip():
                        has_proxy = True
            if has_proxy:
                existing = [item.strip() for item in (env.get('NO_PROXY') or env.get('no_proxy') or '').split(',') if item.strip()]
                merged = ','.join(dict.fromkeys([*existing, '127.0.0.1', 'localhost', '::1']))
                env['NO_PROXY'] = merged
                env['no_proxy'] = merged
    return env


def agy_executable(values, environment=None):
    """Select one original agy binary for native management and ACP execution."""
    inherited = os.environ if environment is None else environment
    explicit = values.get('BERNARD_AGY_EXECUTABLE', '').strip()
    if explicit:
        candidate = Path(explicit)
        if not candidate.is_absolute() or not candidate.is_file() or not os.access(candidate, os.X_OK):
            raise ValueError('BERNARD_AGY_EXECUTABLE 必须是可执行文件的绝对路径')
        return str(candidate.resolve())
    binary = shutil.which('agy', path=inherited.get('PATH'))
    return str(Path(binary).resolve()) if binary else None


def claude_executable(values, environment=None, source=SOURCE):
    """Select one original CLI for native management and SDK execution."""
    inherited = os.environ if environment is None else environment
    explicit = values.get('BERNARD_CLAUDE_EXECUTABLE', '').strip()
    if explicit:
        candidate = Path(explicit)
        if not candidate.is_absolute() or not candidate.is_file() or not os.access(candidate, os.X_OK):
            raise ValueError('BERNARD_CLAUDE_EXECUTABLE 必须是可执行文件的绝对路径')
        return str(candidate.resolve())
    binary = shutil.which('claude', path=inherited.get('PATH'))
    # Prefer the SDK's matching runtime before a different installation on PATH.
    manifest = source / 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'
    if not manifest.is_file():
        return str(Path(binary).resolve()) if binary else None
    sdk = json.loads(manifest.read_text(encoding='utf-8'))
    system = {'Darwin': 'darwin', 'Linux': 'linux', 'Windows': 'win32'}.get(platform.system())
    machine = platform.machine().lower()
    cpu = {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'x64', 'amd64': 'x64'}.get(machine)
    musl = 'musl' in platform.libc_ver()[0].lower()
    for name, version in sdk.get('optionalDependencies', {}).items():
        if not name.startswith('@anthropic-ai/claude-agent-sdk-'):
            continue
        package = source / 'node_modules' / name
        metadata = package / 'package.json'
        if not metadata.is_file():
            continue
        data = json.loads(metadata.read_text(encoding='utf-8'))
        if data.get('version') != version or system not in data.get('os', []) or cpu not in data.get('cpu', []):
            continue
        if system == 'linux' and name.endswith('-musl') != musl:
            continue
        bundled = package / ('claude.exe' if system == 'win32' else 'claude')
        if bundled.is_file() and os.access(bundled, os.X_OK):
            return str(bundled.resolve())
    return str(Path(binary).resolve()) if binary else None


def run_native(root, executor, arguments, source=SOURCE, profile=None):
    native_profiles(root, create=True)
    active = validate_instance_profile_name(profile) if profile else read_active_profile(root)
    values_file = native_env_file(root)
    values = load_profile_env(root, active) if values_file.is_file() else {}
    env = native_environment(root, values, executor, source, profile=active)
    local(root, '.bernard', 'tmp').mkdir(parents=True, exist_ok=True, mode=0o700)
    command = arguments[1:] if arguments[:1] == ['--'] else arguments
    if executor == 'pi':
        ensure_pi_agent_dir(root, active, create=True)
        local(root, '.bernard', 'pi', 'sessions').mkdir(parents=True, exist_ok=True, mode=0o700)
        for argument in command:
            if argument == '--':
                break
            if argument == '--agent-dir' or argument.startswith('--agent-dir='):
                raise ValueError('Bernard Pi 入口固定使用实例内 .bernard/pi 目录，不能覆盖 --agent-dir')
        node = shutil.which('node', path=env.get('PATH'))
        if not node:
            raise ValueError('需要 Node.js >=22.19')
        pi_cli = source / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
        if not pi_cli.is_file():
            raise ValueError('找不到源码内置 Pi CLI；请先执行 install.sh')
        result = subprocess.run([node, str(pi_cli), *command], cwd=root, env=env)
        if result.returncode:
            raise SystemExit(result.returncode)
        return
    binary = (env.get('BERNARD_CLAUDE_EXECUTABLE') if executor == 'claude'
              else env.get('BERNARD_AGY_EXECUTABLE') if executor == 'agy'
              else shutil.which(executor, path=env.get('PATH')))
    if not binary:
        raise ValueError('找不到原版 ' + executor + '；请先安装该 CLI')
    if executor == 'codex':
        # Credential storage is part of the instance boundary, including login
        # and logout. Do not let a native profile select the machine keychain.
        for index, argument in enumerate(command):
            if argument == '--':
                break
            override = ''
            if argument in ('-c', '--config') and index + 1 < len(command):
                override = command[index + 1]
            elif argument.startswith('--config='):
                override = argument[len('--config='):]
            elif argument.startswith('-c'):
                override = argument[3:] if argument.startswith('-c=') else argument[2:]
            if re.match(r'''\s*(?:cli_auth_credentials_store|"cli_auth_credentials_store"|'cli_auth_credentials_store')\s*=''', override):
                raise ValueError('Bernard Codex 入口固定使用实例内文件凭据存储，不能覆盖 cli_auth_credentials_store')
        command = ['-c', 'cli_auth_credentials_store="file"', *command]
    result = subprocess.run([binary, *command], cwd=root, env=env)
    if result.returncode:
        raise SystemExit(result.returncode)


def execution_policy(root, source=SOURCE, profile=None):
    filename = profile_config_path(root, 'execution-policy.json', profile)
    if not filename.exists():
        filename = source / 'core/config/execution-policy.example.json'
    try:
        policy = json.loads(filename.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise ValueError('execution-policy.json 必须是可读取的 JSON 对象') from None
    if not isinstance(policy, dict) or set(policy) != {'default_executor', 'allowed_branch_executors'}:
        raise ValueError('execution-policy.json 仅允许 default_executor 和 allowed_branch_executors 两个字段')
    default, allowed = policy['default_executor'], policy['allowed_branch_executors']
    if not isinstance(default, str) or not default.strip():
        raise ValueError('execution-policy.json default_executor 必须是非空字符串')
    if not isinstance(allowed, list) or not allowed or any(not isinstance(item, str) or not item.strip() for item in allowed):
        raise ValueError('execution-policy.json allowed_branch_executors 必须是非空字符串数组')
    if len(set(allowed)) != len(allowed) or default not in allowed:
        raise ValueError('execution-policy.json allowed_branch_executors 必须不重复且包含 default_executor')
    return policy


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + '.new')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    tmp.chmod(0o600)
    tmp.replace(path)


def handbook_metadata(source=SOURCE):
    handbook = source / 'docs/BERNARD.md'
    package = source / 'package.json'
    if not handbook.is_file() or not package.is_file():
        raise ValueError('Bernard 自运维手册或 package.json 缺失')
    handbook_bytes = handbook.read_bytes()
    build = json.loads(package.read_text(encoding='utf-8')).get('version')
    if not isinstance(build, str):
        raise ValueError('Bernard 自运维兼容版本无效')
    return handbook_bytes, {
        'bernard_version': build,
        'handbook_version': 1,
        'profile_schema_version': 1,
        'control_plane_schema_version': 1,
        'control_plane_available': 'read-only',
        'compatibility': {'runtime_profile_catalog': 1, 'root_policy': 1, 'bernard_config': 1, 'instance_display_name': 1},
    }


def project_handbook(root, source=SOURCE):
    handbook_bytes, metadata = handbook_metadata(source)
    directory = local(root, '.bernard', 'docs')
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = directory / 'BERNARD.md'
    temporary = target.with_name(target.name + '.new')
    temporary.write_bytes(handbook_bytes)
    temporary.chmod(0o600)
    temporary.replace(target)
    save_json(directory / 'manifest.json', {**metadata, 'generated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())})


def check_handbook_projection(root, source=SOURCE):
    directory = local(root, '.bernard', 'docs')
    handbook = directory / 'BERNARD.md'
    manifest_file = directory / 'manifest.json'
    _, expected = handbook_metadata(source)
    try:
        if not handbook.is_file() or not manifest_file.is_file():
            raise ValueError
        manifest = json.loads(manifest_file.read_text(encoding='utf-8'))
    except (OSError, ValueError, json.JSONDecodeError):
        raise ValueError('Bernard 自运维手册投影不匹配') from None
    generated = manifest.get('generated_at') if isinstance(manifest, dict) else None
    if not isinstance(manifest, dict) or manifest.get('handbook_version') != expected['handbook_version'] or not isinstance(generated, str) or not generated:
        raise ValueError('Bernard 自运维手册投影不匹配')
    return manifest


def project_instance_display(root, values):
    save_json(local(root, '.bernard', 'config', 'instance.json'), {
        'version': 1,
        'name': instance_name(values),
    })


def check_instance_display_projection(root, values):
    filename = local(root, '.bernard', 'config', 'instance.json')
    try:
        if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 4096:
            raise ValueError
        actual = json.loads(filename.read_text(encoding='utf-8'))
    except (OSError, ValueError, json.JSONDecodeError):
        raise ValueError('实例显示名投影不匹配；请执行 start.sh --prepare') from None
    expected = {'version': 1, 'name': instance_name(values)}
    if actual != expected:
        raise ValueError('实例显示名投影不匹配；请执行 start.sh --prepare')
    return actual


def legacy_config_moves(root):
    pairs = [(('.env',), '.env'), (('Bernard', 'skills'), 'skills'),
             (('Bernard', 'mcp.json'), 'mcp.json'), (('Bernard', 'agents.json'), 'agents.json')]
    return [(local(root, *old), local(root, 'config', new)) for old, new in pairs if local(root, *old).exists()]


def migrate_config(root):
    """Relocate editable configuration once; never overwrite a competing layout."""
    moves = legacy_config_moves(root)
    if not moves:
        return
    with contextlib.ExitStack() as stack:
        lockfile = local(root, '.bernard', 'launcher.lock')
        if lockfile.exists():
            lock = stack.enter_context(lockfile.open('a'))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError('请先停止此运行目录的 Bernard，再迁移 config/ 配置') from None
        converted = None
        for old, new in moves:
            if new.exists() or new.is_symlink():
                raise ValueError(f'新旧配置同时存在，请手动合并后移走旧位置：{old} → {new}；未迁移任何文件')
            if old.is_symlink() or (not old.is_file() and not old.is_dir()):
                raise ValueError('旧配置含符号链接或特殊文件，请手动迁移：' + str(old))
            if old.name == 'agents.json':
                converted = json.loads(old.read_text(encoding='utf-8'))
                if not isinstance(converted, dict):
                    raise ValueError('旧 agents.json 必须是角色对象；未迁移任何文件')
                for entry in converted.values():
                    if isinstance(entry, dict) and isinstance(entry.get('skills'), list):
                        entry['skills'] = ['config/skills/' + item if isinstance(item, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]*', item) else item for item in entry['skills']]
        local(root, 'config').mkdir(exist_ok=True, mode=0o700)
        # Convert before rename; rerunning after interruption keeps path references unchanged.
        if converted is not None:
            old_agents = local(root, 'Bernard', 'agents.json')
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=old_agents.parent, delete=False) as output:
                temporary = Path(output.name)
                try:
                    json.dump(converted, output, ensure_ascii=False, indent=2)
                    output.write('\n')
                    output.close()
                    temporary.chmod(0o600)
                    temporary.replace(old_agents)
                finally:
                    temporary.unlink(missing_ok=True)
        for old, new in moves:
            if old.is_dir():
                old.rename(new)
            else:
                # Exclusive destination creation also protects against concurrent editors.
                os.link(old, new)
                old.unlink()
                new.chmod(0o600)


def require_dependencies(source=SOURCE):
    for name, version in PLUGIN_VERSIONS.items():
        manifest = source / 'node_modules' / name / 'package.json'
        if not manifest.is_file() or json.loads(manifest.read_text()).get('version') != version:
            raise ValueError(f'缺少 {name}@{version}；请先执行源码目录的 install.sh')


def pi_branch_limits(branch):
    heap = branch.get('heap_mb', PI_BRANCH_LIMIT_FIELDS['heap_mb'])
    if type(heap) is not int or not 64 <= heap <= 1024:
        raise ValueError('config/pi-branch.json 的 heap_mb 必须为 64..1024 的整数（MiB）')
    selected = branch.get('image_budget', {})
    limits = {'source': 4*1024*1024, 'batch': 8*1024*1024, 'session': 16*1024*1024,
              'preview': 256*1024, 'previews': 4*1024*1024, 'request': 1024*1024,
              'dimension': 4096, 'pixels': 8*1024*1024, 'count': 128, 'display': 1024}
    if not isinstance(selected, dict) or any(k not in limits or type(v) is not int or not 1 <= v <= limits[k] for k, v in selected.items()):
        raise ValueError('config/pi-branch.json 的 image_budget 只接受已知预算的正整数收紧值')
    semantic = branch.get('semantic_batch', {})
    if not isinstance(semantic, dict):
        raise ValueError('config/pi-branch.json 的 semantic_batch 必须为对象')
    result = {'BERNARD_PI_BRANCH_HEAP_MB': str(heap), 'BERNARD_PI_IMAGE_BUDGET_JSON': json.dumps(selected, separators=(',', ':'))}
    if semantic:
        result['BERNARD_PI_SEMANTIC_BATCH_CONFIG_JSON'] = json.dumps(semantic, separators=(',', ':'))
    return result


MAIN_CONTEXT_RATIOS = {'BERNARD_MAIN_COMPACT_RATIO': '0.48', 'BERNARD_MAIN_KEEP_RATIO': '0.12', 'BERNARD_MAIN_SUMMARY_RATIO': '0.037'}


def main_context_ratios(values):
    ratios = {}
    for key, default in MAIN_CONTEXT_RATIOS.items():
        raw = values.get(key, '').strip() or default
        try:
            value = float(raw)
        except ValueError:
            value = -1
        if not 0 < value < 1:
            raise ValueError(key + ' 必须是 0 到 1 之间的小数')
        ratios[key] = raw
    if float(ratios['BERNARD_MAIN_KEEP_RATIO']) >= float(ratios['BERNARD_MAIN_COMPACT_RATIO']):
        raise ValueError('BERNARD_MAIN_KEEP_RATIO 必须小于 BERNARD_MAIN_COMPACT_RATIO')
    auto = values.get('BERNARD_MAIN_AUTO_COMPACT', 'true').strip() or 'true'
    if auto not in ('true', 'false'):
        raise ValueError('BERNARD_MAIN_AUTO_COMPACT 必须为 true 或 false')
    return {**ratios, 'BERNARD_MAIN_AUTO_COMPACT': auto}


MAIN_STEER_WINDOW_DEFAULT = '20'
MAX_STEER_WINDOW_SEC = 9007199254740  # floor(Number.MAX_SAFE_INTEGER / 1000)


def main_steer_window(values, base_env=None):
    raw = values.get('BERNARD_MAIN_STEER_WINDOW', '').strip()
    if not raw:
        if values.get('BERNARD_MAIN_STEER', '').strip() == '0':
            return 'off'
        if base_env:
            env_raw = str(base_env.get('BERNARD_MAIN_STEER_WINDOW', '')).strip()
            if env_raw:
                raw = env_raw
            elif str(base_env.get('BERNARD_MAIN_STEER', '')).strip() == '0':
                return 'off'
    if not raw:
        return MAIN_STEER_WINDOW_DEFAULT
    if raw in ('off', 'always'):
        return raw
    if re.fullmatch(r'[1-9][0-9]*', raw) and int(raw) <= MAX_STEER_WINDOW_SEC:
        return raw
    raise ValueError('BERNARD_MAIN_STEER_WINDOW 必须为 off、always 或正整数秒数')


def environment(root, values, source=SOURCE, branch=None, profile=None, projected_files=None):
    state = local(root, '.bernard')
    home = local(root, '.bernard', 'home')
    profiles = native_profiles(root)
    projected = projected_files or {}
    env = {name: value for name, value in os.environ.items()
           if not name.startswith(NATIVE_ENV_PREFIXES) and name not in NATIVE_AUTH_ENV}
    mcp_file = profile_config_path(root, 'mcp.json', profile)
    shared_mcp_names = set()
    if mcp_file.is_file():
        shared_mcp_names = set(re.findall(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}', mcp_file.read_text(encoding='utf-8')))
        env.update({name: values[name] for name in shared_mcp_names if name in values})
    for flag, default in (('BERNARD_WEBCHAT_ACTIVITY', '1'), ('BERNARD_WEBCHAT_REPLY_PREVIEW', '1')):
        value = values.get(flag, default).strip()
        if value not in ('0', '1'):
            raise ValueError(flag + ' 必须为 0 或 1')
        env[flag] = value
    env.pop('BERNARD_PI_SEMANTIC_BATCH_CONFIG_JSON', None)
    env.update(pi_branch_limits(branch or {}))
    env.update(main_context_ratios(values))
    env['BERNARD_MAIN_STEER_WINDOW'] = main_steer_window(values, env)
    env.pop('BERNARD_UPSTREAM_TOKEN', None)
    if values.get('BERNARD_UPSTREAM_TOKEN'):
        env['BERNARD_UPSTREAM_TOKEN'] = values['BERNARD_UPSTREAM_TOKEN']
    for item in branch_instances_config(root, profile)['instances']:
        if item['enabled'] and values.get(item['auth_token_env']):
            env[item['auth_token_env']] = values[item['auth_token_env']]
    for item in remote_runners_config(root, profile)['runners']:
        if item['enabled'] and 'auth_token_env' in item and values.get(item['auth_token_env']):
            env[item['auth_token_env']] = values[item['auth_token_env']]
    env.pop('BERNARD_MAIN_CONFIG', None)
    selected_claude = claude_executable(native_executor_values(root, 'claude'), source=source)
    if selected_claude:
        env['BERNARD_CLAUDE_EXECUTABLE'] = selected_claude
    else:
        env.pop('BERNARD_CLAUDE_EXECUTABLE', None)
    selected_agy = agy_executable(native_executor_values(root, 'agy'))
    if selected_agy:
        env['BERNARD_AGY_EXECUTABLE'] = selected_agy
    else:
        env.pop('BERNARD_AGY_EXECUTABLE', None)
    env.pop('BERNARD_MAIN_INGRESS_TOKEN', None)
    env.pop('BERNARD_A2A_INGRESS_TOKEN', None)
    for token, _, _ in UI_SERVICES.values():
        env.pop(token, None)  # UI access codes stay in config/.env, never in model processes.
    shared_memory = values.get('BERNARD_MEM_MEMORY_ROOT', '').strip() or os.environ.get('BERNARD_MEM_MEMORY_ROOT', '').strip() or str(local(root, 'Bernard'))
    if not Path(shared_memory).is_absolute():
        raise ValueError('BERNARD_MEM_MEMORY_ROOT 必须是绝对路径')
    env.update({
        'BERNARD_INSTANCE_NAME': instance_name(values),
        'BERNARD_ACTIVE_PROFILE': profile or BASE_INSTANCE_PROFILE,
        'BERNARD_LLM_PROXY': values.get('BERNARD_LLM_PROXY', '').strip(),
        'HOME': str(home), 'USERPROFILE': str(home),
        'CODEX_HOME': str(home / '.codex'),
        'CLAUDE_CONFIG_DIR': str(profiles['claude']),
        'BERNARD_RUN_ROOT': str(root), 'BERNARD_SOURCE_ROOT': str(source),
        'BERNARD_ENV_FILE': str(projected.get('env') or local(root, 'config', '.env')), 'BERNARD_WORKSPACE': str(root),
        'BERNARD_AGENT_STATE': str(state / 'agent'),
        'BERNARD_GUARD_EXTENSION': str(source / 'core/extensions/pi-guard.ts'),
        'BERNARD_SUBAGENTS_ROOT': str(source / 'node_modules/@tintinweb/pi-subagents'),
        'BERNARD_TOOLKIT_ROOT': str(source / 'node_modules/pi-openai-toolkit'),
        'BERNARD_CODEX_ROOT': str(source / 'connect/codex/plugins/bernard-codex'),
        'BERNARD_CLAUDE_CODE_ROOT': str(source / 'connect/claude-code'),
        'BERNARD_AGY_ROOT': str(source / 'connect/antigravity-cli'),
        'BERNARD_PYTHON': sys.executable,
        'PI_CODING_AGENT_DIR': str(pi_agent_dir(root, profile)),
        'PI_CODING_AGENT_SESSION_DIR': str(state / 'pi/sessions'),
        'PI_OFFLINE': '1', 'PI_TELEMETRY': '0', 'NO_COLOR': '1',
        'BERNARD_MEM_MEMORY_ROOT': shared_memory,
        'BERNARD_RULES_ROOT': str(home / 'Bernard-mem'),
        'BERNARD_CONNECT_SOCKET': str(state / 'connect/run/api.sock'),
        'BERNARD_PI_GUARD_LOG_DIR': str(state / 'logs/pi-guard'),
        'BERNARD_MAIN_ONLY': '1',
        'BERNARD_MAIN_HOST': values.get('BERNARD_MAIN_HOST', 'broker'),
        'BERNARD_MODEL_API_KEY': values.get('BERNARD_API_KEY', ''),
        'PYTHONDONTWRITEBYTECODE': '1',
        'TMPDIR': str(state / 'tmp'), 'TMP': str(state / 'tmp'), 'TEMP': str(state / 'tmp'),
        'XDG_CONFIG_HOME': str(home / '.config'), 'XDG_DATA_HOME': str(home / '.local/share'),
        'XDG_CACHE_HOME': str(state / 'cache'), 'XDG_STATE_HOME': str(home / '.local/state'),
        'GOCACHE': str(state / 'cache/go-build'), 'GOMODCACHE': str(state / 'cache/go-mod'),
        'GOPATH': str(state / 'cache/go'), 'GOTMPDIR': str(state / 'tmp'),
        'npm_config_cache': str(state / 'cache/npm'), 'PNPM_HOME': str(state / 'cache/pnpm'),
    })
    env.update({'LOOP_GUARD_ENABLED': 'true', 'LOOP_GUARD_WARN_THRESHOLD': '3',
                'LOOP_GUARD_BLOCK_THRESHOLD': '5', 'LOOP_GUARD_ABORT_THRESHOLD': '3',
                'LOOP_GUARD_IGNORE_TOOLS': '', 'LOOP_GUARD_IGNORE_ERRORS': 'false',
                'LOOP_GUARD_USE_TERMINATE': 'false'})
    env.pop('LD_PRELOAD', None)
    env.pop('NODE_OPTIONS', None)
    for name in ('BERNARD_MAIN_HISTORY_TOKEN', 'BERNARD_MAIN_VISIBLE_HISTORY', 'BERNARD_MAIN_HISTORY_SCOPE'):
        env.pop(name, None)
    for env_key, slot in (
        ('BERNARD_NATIVE_EXECUTORS_FILE', 'native_executors'),
        ('BERNARD_AGENTS_FILE', 'agents'),
        ('BERNARD_MCP_FILE', 'mcp'),
    ):
        if projected.get(slot):
            env[env_key] = str(projected[slot])
        else:
            env.pop(env_key, None)
    for role, model in role_models(values, branch).items():
        if model.get('PROVIDER'):
            env.pop('BERNARD_' + role.upper() + '_MODEL_API_KEY', None)
        else:
            env['BERNARD_' + role.upper() + '_MODEL_API_KEY'] = model['API_KEY']
    for name in native_model_env_keys(root) | set(native_executor_values(root, 'codex')) | set(native_executor_values(root, 'agy')):
        # Private credentials stay native; explicitly shared Pi MCP refs retain their source.
        if name not in ('BERNARD_AGY_EXECUTABLE',) and (name not in shared_mcp_names or name not in values):
            env.pop(name, None)
    return env


def memory_directory(root):
    memory = local(root, 'Bernard')
    memory.mkdir(exist_ok=True, mode=0o700)
    return memory


def environment_description(mode='auto'):
    system, release = platform.system(), platform.release()
    termux = sys.platform == 'android' or 'com.termux' in os.environ.get('PREFIX', '')
    wsl = system == 'Linux' and 'microsoft' in release.lower()
    docker = Path('/.dockerenv').exists()
    if mode != 'auto':
        execution = mode + '（启动配置声明）'
    elif termux:
        execution = 'Termux'
    elif wsl:
        execution = 'WSL'
    elif docker:
        execution = 'Docker（检测到容器标记）'
    else:
        execution = '直接运行（未检测到 Termux/WSL/Docker 标记；其他虚拟化未知）'
    os_name = 'Android / Termux' if termux else {'Darwin': 'macOS', 'Windows': 'Windows'}.get(system, system)
    return '\n'.join([
        '- 当前进程系统：' + os_name,
        '- 系统版本：' + release,
        '- 架构：' + platform.machine(),
        '- 执行方式：' + execution,
        '- 宿主设备与宿主系统：未自动确认。',
    ])


def instance_documents(root, source=SOURCE, mode='auto'):
    migrate_config(root)
    memory_directory(root)
    local(root, 'config', 'skills').mkdir(parents=True, exist_ok=True, mode=0o700)
    for name in ('agents', 'mcp', 'execution-policy', 'native-executors', 'model-profiles', 'branch-instances', 'a2a-server'):
        target = local(root, 'config', name + '.json')
        if not target.exists():
            with target.open('x', encoding='utf-8') as output:
                suffix = '.example.json' if name == 'execution-policy' else '.template.json'
                output.write((source / 'core/config' / (name + suffix)).read_text(encoding='utf-8'))
            target.chmod(0o600)
    for name in ('SOUL', 'USER', 'ENVIRONMENT'):
        filename = local(root, 'Bernard', name + '.md')
        if not filename.exists():
            template = (source / 'core/config' / (name + '.template.md')).read_text(encoding='utf-8')
            if name == 'SOUL':
                legacy = local(root, 'Bernard', 'IDENTITY.md')
                if legacy.is_file():
                    # Preserve arbitrary legacy prose without guessing a profile split.
                    template = legacy.read_text(encoding='utf-8')
            with filename.open('x', encoding='utf-8') as output:
                output.write(template)
            filename.chmod(0o600)
    filename = local(root, 'Bernard', 'ENVIRONMENT.md')
    original = filename.read_text(encoding='utf-8')
    begin, end = '<!-- bernard:environment:start -->', '<!-- bernard:environment:end -->'
    if original.count(begin) != 1 or original.count(end) != 1 or original.index(begin) >= original.index(end):
        raise ValueError('ENVIRONMENT.md 自动检测区标记不完整，请恢复模板标记；人工补充未覆盖')
    updated = original[:original.index(begin) + len(begin)] + '\n' + environment_description(mode) + '\n' + original[original.index(end):]
    if updated != original:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=filename.parent, delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(updated)
                output.close()
                temporary.chmod(0o600)
                temporary.replace(filename)
            finally:
                temporary.unlink(missing_ok=True)


def check_main_prompts(source=SOURCE):
    # Keep this list identical to core/agent/src/main-prompt.ts MAIN_PROMPT_FILES.
    for name in ('main/role.md', 'main/tasks.md', 'common/delivery.md', 'main/reply.md'):
        filename = source / 'core/agent/prompts' / name
        if not filename.is_file() or not filename.read_text(encoding='utf-8').strip():
            raise ValueError('main 固定提示缺失或为空：' + name)


def check_capabilities(root, values, source=SOURCE, profile=None):
    node = shutil.which('node')
    if not node:
        raise ValueError('检查角色能力配置需要 Node；请先安装运行依赖')
    projected = {}
    agents_override = profile_overlay_file(root, 'agents.json', profile)
    if agents_override:
        projected['agents'] = agents_override
    mcp_override = profile_overlay_file(root, 'mcp.json', profile)
    if mcp_override:
        projected['mcp'] = mcp_override
    result = subprocess.run([node, '--experimental-strip-types', str(source / 'core/agent/bin/check-capabilities.mjs'), str(root)],
                            env=environment(root, values, source, profile=profile, projected_files=projected), capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip()[-2000:] or '角色能力配置检查失败')


def check_codex_mcp_entrypoints(root):
    profile = native_profiles(root)['codex']
    script_suffixes = ('.mjs', '.js', '.cjs', '.py', '.sh')
    for filename in [profile / 'config.toml', *profile.glob('*.config.toml')]:
        if not filename.is_file():
            continue
        content = filename.read_text(encoding='utf-8')
        if 'mcp_servers' not in content:
            continue
        try:
            import tomllib
        except ImportError:
            raise ValueError('解析 Codex 原生 MCP 配置需要 Python 3.11 或更新版本') from None
        try:
            parsed = tomllib.loads(content)
        except ValueError:
            raise ValueError('Codex 原生配置 TOML 无效：' + str(filename)) from None
        servers = parsed.get('mcp_servers')
        if not isinstance(servers, dict):
            continue
        for name, entry in servers.items():
            if not isinstance(entry, dict) or entry.get('enabled') is False:
                continue
            args = entry.get('args')
            if isinstance(args, list) and args and isinstance(args[0], str):
                first = args[0]
                if os.path.isabs(first) and first.lower().endswith(script_suffixes) and not Path(first).is_file():
                    raise ValueError(f'Codex 原生 MCP 服务器 "{name}" 引用的脚本不存在：{first}')


def check_native_executors(root, source=SOURCE, profile=None):
    node = shutil.which('node')
    if not node:
        raise ValueError('需要 Node.js >=22.19')
    check_codex_mcp_entrypoints(root)
    env = os.environ.copy()
    override = profile_overlay_file(root, 'native-executors.json', profile)
    if override:
        env['BERNARD_NATIVE_EXECUTORS_FILE'] = str(override)
    else:
        env.pop('BERNARD_NATIVE_EXECUTORS_FILE', None)
    result = subprocess.run([node, '--experimental-strip-types', str(source / 'core/agent/bin/check-native-executors.mjs'), str(root)],
                            env=env, capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip()[-2000:] or '原生执行配置检查失败')


def prepare(root, values, source=SOURCE, *, branch_only=False, profile=None, _prechecked=None):
    active_profile = validate_instance_profile_name(profile) if profile else BASE_INSTANCE_PROFILE
    if active_profile != BASE_INSTANCE_PROFILE:
        instance_profile_dir(root, active_profile)
    existing = pi_branch_file(root, active_profile)
    uses_profile_pi_branch = bool(profile_overlay_file(root, 'pi-branch.json', active_profile))
    created = not (existing.exists() or existing.is_symlink())
    if _prechecked is not None:
        candidate_branch, runtime_profiles, policy, instances, runners = _prechecked
    else:
        # Validate the file start would use before writing anything.
        candidate_branch = read_pi_branch(root, active_profile) if not created else None
        validate(values, candidate_branch, branch_only=branch_only)
        runtime_profiles = model_profiles(root, values, candidate_branch, active_profile)
        policy = execution_policy(root, source, active_profile)
        instances = branch_instances_config(root, active_profile)
        runners = remote_runners_config(root, active_profile)
        collect_profile_native_overlays(root, active_profile)
    check_pi_oauth_credentials(root, role_models(values, candidate_branch), active_profile)
    check_native_executors(root, source, active_profile)
    if created and not uses_profile_pi_branch and ensure_pi_branch(root, values):
        print('已按主配置生成 Pi branch 配置：config/pi-branch.json', file=sys.stderr)
        branch = read_pi_branch(root, active_profile)
        validate(values, branch, branch_only=branch_only)
        runtime_profiles = model_profiles(root, values, branch, active_profile)
    else:
        branch = candidate_branch if candidate_branch is not None else read_pi_branch(root, active_profile)
    native_profiles(root)
    instance_documents(root, source, values.get('BERNARD_EXECUTION_MODE', 'auto'))
    state = local(root, '.bernard')
    for name in ('home', 'config', 'logs', 'tmp', 'cache', 'pi/sessions', 'agent', 'connect'):
        local(root, '.bernard', name).mkdir(parents=True, exist_ok=True, mode=0o700)
    project_handbook(root, source)
    project_instance_display(root, values)
    native_profiles(root, create=True)
    sync_profile_native_overlays(root, active_profile)
    projected_files = {}
    effective_env = state / 'config' / 'effective.env'
    if active_profile != BASE_INSTANCE_PROFILE:
        write_env_file(effective_env, values)
        projected_files['env'] = effective_env
    else:
        effective_env.unlink(missing_ok=True)
    for slot, src_name, dst_rel in (
        ('native_executors', 'native-executors.json', ('agent', 'native-executors.json')),
        ('agents', 'agents.json', ('agent', 'agents.json')),
        ('mcp', 'mcp.json', ('agent', 'mcp.json')),
    ):
        override = profile_overlay_file(root, src_name, active_profile)
        target = state.joinpath(*dst_rel)
        if override:
            tmp = target.with_name(target.name + '.new')
            tmp.write_bytes(override.read_bytes())
            tmp.chmod(0o600)
            tmp.replace(target)
            projected_files[slot] = target
        else:
            target.unlink(missing_ok=True)
    env = environment(root, values, source, branch, profile=active_profile, projected_files=projected_files)
    if branch_only:
        env['BERNARD_BRANCH_ONLY'] = '1'
    else:
        env.pop('BERNARD_BRANCH_ONLY', None)
    env['BERNARD_MAIN_INGRESS_TOKEN'] = secrets.token_urlsafe(32)
    check_main_prompts(source)
    check_capabilities(root, values, source, active_profile)
    template = source / 'core/bernard-mem-template'
    rules = local(root, '.bernard', 'home', 'Bernard-mem')
    if not rules.exists():
        shutil.copytree(template, rules)
    pi_state = ensure_pi_agent_dir(root, active_profile, create=True)
    models = role_models(values, branch)
    providers = {role: role_provider(role, model) for role, model in models.items()}
    selections = {role: providers[role] + '/' + model['MODEL'] for role, model in models.items()}
    packages = [str(source / 'core/agent')]
    packages.extend([str(source / 'node_modules/@tintinweb/pi-subagents'), {
        'source': str(source / 'node_modules/pi-openai-toolkit'),
        'extensions': ['src/responses-websocket/extension.ts'], 'skills': [], 'prompts': [], 'themes': [],
    }])
    settings_file = pi_state / 'settings.json'
    settings = json.loads(settings_file.read_text()) if settings_file.exists() else {}
    settings.update(defaultProvider=providers['main'], defaultModel=models['main']['MODEL'],
                    skills=['!**'],
                    defaultThinkingLevel=models['main']['THINKING'], packages=packages,
                    bernardModels=selections,
                    bernardModelThinking={role: model['THINKING'] for role, model in models.items()},
                    extensions=['-builtin:mcp', str(source / 'core/extensions/pi-guard.ts'),
                                str(source / 'core/extensions/mcp-sdk-loader.ts'),
                                str(source / 'core/extensions/bernard-mem.ts'),
                                str(source / 'core/extensions/outbound-policy.ts'),
                                str(source / 'core/extensions/instance-context.ts'),
                                str(source / 'core/extensions/loop-guard.ts')],
                    retry={'enabled': True, 'maxRetries': 19})
    save_json(settings_file, settings)
    model_config = build_pi_models_config(source, models, providers)
    save_json(pi_state / 'models.json', model_config)
    if not (pi_state / 'auth.json').exists():
        save_json(pi_state / 'auth.json', {})
    save_json(state / 'agent/branch-config.json', {'max_active_branches': positive(values, 'BERNARD_MAX_ACTIVE_BRANCHES', 3)})
    save_json(state / 'agent/execution-policy.json', policy)
    save_json(state / 'agent/model-profiles.json', runtime_profiles)
    save_json(state / 'agent/branch-instances.json', instances)
    save_json(state / 'agent/remote-runners.json', runners)
    a2a_cfg = a2a_server_config(root, values, active_profile)
    a2a_projected = state / 'config/a2a-server.json'
    if a2a_cfg['enabled']:
        env['BERNARD_A2A_INGRESS_TOKEN'] = secrets.token_urlsafe(32)
        save_json(a2a_projected, {
            'version': 1,
            'enabled': True,
            'root': str(root.resolve()),
            'socket': str((state / 'agent/broker.sock').resolve()),
            'instance_name': env['BERNARD_INSTANCE_NAME'],
            'host': a2a_cfg['host'],
            'port': a2a_cfg['port'],
            'sync_wait_ms': a2a_cfg['sync_wait_ms'],
            'agent_card': a2a_cfg['agent_card'],
            'peers': a2a_cfg['peers'],
        })
    else:
        env.pop('BERNARD_A2A_INGRESS_TOKEN', None)
        a2a_projected.unlink(missing_ok=True)
    project_active_profile(root, values, branch, policy, active_profile, source)
    pi_cli = source / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
    node = shutil.which('node')
    if not node:
        raise ValueError('需要 Node.js >=22.19')
    q = lambda value: json.dumps(str(value), ensure_ascii=False)
    channels = [] if branch_only else channel_configs(values, source)
    has_im = bool(channels)
    owner = channels[0]['route'] if channels else ('bernard:main' if branch_only else 'webchat:bernard')
    if branch_only:
        routes = []
    elif has_im:
        routes = [
            {'channel': 'bridge:web:bernard', 'origin': 'bridge:web:bernard'},
            {'channel': 'bridge:web-admin:bernard', 'origin': 'bridge:web:bernard'},
            {'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'},
        ]
        routes.extend({'channel': item['route'], 'origin': item['route']} for item in channels)
    else:
        routes = [
            {'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'},
        ]
    main_config = state / 'config/main.json'
    save_json(main_config, {'cwd': str(root), 'project': 'bernard', 'routes': routes, 'previous_owner_route': owner,
                           'command': [node, str(pi_cli), '--mode', 'rpc', '--no-skills', '--model', selections['main'],
                                       '--thinking', models['main']['THINKING']],
                           'turn_helper': str(source / 'core/agent/runtime/turn-context.ts'),
                           'connect_socket': str(state / 'connect/run/api.sock')})
    if not branch_only:
        save_json(state / 'config/webchat.json', {
            'version': 1, 'root': str(root.resolve()), 'project': 'bernard', 'channel': 'webchat:bernard',
            'instance_name': env['BERNARD_INSTANCE_NAME'],
            'broker_socket': str((state / 'agent/broker.sock').resolve()),
            'ingress_token': env['BERNARD_MAIN_INGRESS_TOKEN'],
        })
    env['BERNARD_MAIN_CONFIG'] = str(main_config)
    wrapper = local(root, '.bernard', 'config', 'pi-connect-adapter')
    file = local(root, '.bernard', 'config', 'connect.toml')
    if branch_only or not has_im:
        file.unlink(missing_ok=True)
        wrapper.unlink(missing_ok=True)
        return env, local(root, '.bernard', 'config', 'main.json')
    # A launch wrapper pins original Pi and preserves the caller-owned environment.
    entry = source / 'core/agent/bin/pi-connect-adapter.mjs'
    wrapper.write_text('#!/bin/sh\nexec ' + shell_quote(node) + ' ' + shell_quote(str(entry)) + ' "$@"\n')
    wrapper.chmod(0o700)
    custom_commands = (
        '\n[[commands]]\nname = "profile"\ndescription = "查看或切换 Bernard 配置预设"\nprompt = "/profile {{args}}"\n'
        '\n[[commands]]\nname = "login-google"\ndescription = "远程登录或刷新 Google AI Ultra OAuth 凭据"\nprompt = "/login-google {{args}}"\n'
    )
    config = f'''# Generated from the run directory config/.env by Bernard.
data_dir = {q(state / 'connect')}
language = "zh"
workspace_idle_timeout_mins = 0
[log]
level = "info"
[management]
enabled = true
port = {positive(values, 'BERNARD_WEB_PORT', 9820, 65535)}
token = {q(values['BERNARD_WEB_TOKEN'])}
[bridge]
enabled = true
port = {positive(values, 'BERNARD_BRIDGE_PORT', 9810, 65535)}
token = {q(values['BERNARD_WEB_TOKEN'])}{custom_commands}
[[projects]]
name = "bernard"
reset_on_idle_mins = 0
reply_footer = false
show_context_indicator = false
disabled_commands = ["new", "switch", "delete", "fork", "dir", "cd", "model", "provider", "reasoning", "mode", "compress"]
[projects.agent]
type = "pi"
[projects.agent.options]
work_dir = {q(root)}
cmd = {q(wrapper)}
model = {q(selections['main'])}
'''
    for item in channels:
        config += platform_toml(item['type'], runtime_platform_options(item, root))
    config += '\n[display]\nmode = "compact"\nthinking_messages = false\ntool_messages = false\n'
    file.write_text(config)
    file.chmod(0o600)
    return env, file


def shell_quote(value):
    return "'" + value.replace("'", "'\"'\"'") + "'"


def source_environment(source=SOURCE):
    """Dependency/build state is shared by this source checkout, never an instance."""
    state = local(source, '.build')
    for name in ('home', 'tmp', 'cache', 'bin'):
        local(source, '.build', name).mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env.update({
        'HOME': str(state / 'home'), 'USERPROFILE': str(state / 'home'),
        'XDG_CONFIG_HOME': str(state / 'home/.config'),
        'XDG_DATA_HOME': str(state / 'home/.local/share'),
        'XDG_STATE_HOME': str(state / 'home/.local/state'),
        'XDG_CACHE_HOME': str(state / 'cache'),
        'TMPDIR': str(state / 'tmp'), 'TMP': str(state / 'tmp'), 'TEMP': str(state / 'tmp'),
        'GOCACHE': str(state / 'cache/go-build'), 'GOMODCACHE': str(state / 'cache/go-mod'),
        'GOPATH': str(state / 'cache/go'), 'GOTMPDIR': str(state / 'tmp'),
        'npm_config_cache': str(state / 'cache/npm'), 'PNPM_HOME': str(state / 'cache/pnpm'),
        'CI': 'true', 'PYTHONDONTWRITEBYTECODE': '1',
    })
    return env


def connect_pin(source=SOURCE):
    return json.loads((source / 'core/config/pi-connect.json').read_text())


def connect_source(source=SOURCE):
    return local(source, '.build', 'dependencies', 'pi-connect-' + connect_pin(source)['commit'])


def verify_connect(source=SOURCE):
    tree = connect_source(source)
    manifest = tree.with_suffix('.files.json')
    if not manifest.is_file():
        raise ValueError('缺少固定版本原版 pi-connect；请执行 install.sh')
    originals = json.loads(manifest.read_text())
    for name, digest in originals.items():
        filename = local(tree, name)
        if not filename.is_file() or filename.is_symlink() or hashlib.sha256(filename.read_bytes()).hexdigest() != digest:
            raise ValueError('原版 pi-connect 文件被修改：' + name)
    for folder, directories, names in os.walk(tree):
        if Path(folder) == tree / 'web':
            directories[:] = [name for name in directories if name not in ('node_modules', 'dist')]
        for name in names:
            rel = (Path(folder) / name).relative_to(tree).as_posix()
            if rel not in originals:
                raise ValueError('原版 pi-connect 目录含额外文件：' + rel)
    return tree


def fetch_connect(source=SOURCE):
    pin = connect_pin(source)
    tree = connect_source(source)
    if tree.exists():
        return verify_connect(source)
    downloads = local(source, '.build', 'downloads')
    downloads.mkdir(parents=True, exist_ok=True)
    archive = downloads / ('pi-connect-' + pin['commit'] + '.tar.gz')
    if not archive.exists():
        with urlopen(pin['archive'], timeout=60) as response, archive.with_suffix('.part').open('wb') as output:
            shutil.copyfileobj(response, output)
        archive.with_suffix('.part').replace(archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != pin['sha256']:
        raise ValueError('pi-connect 下载校验失败，请核对后重新下载：' + str(archive))
    tree.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pi-connect-', dir=tree.parent) as tmp:
        target = Path(tmp) / 'source'
        target.mkdir()
        files = {}
        with tarfile.open(archive) as package:
            for member in package.getmembers():
                parts = Path(member.name).parts[1:]
                if not parts:
                    continue
                if member.issym() or member.islnk() or not (member.isdir() or member.isfile()):
                    raise ValueError('pi-connect 归档含不支持的文件类型')
                filename = local(target, *parts)
                if member.isdir():
                    filename.mkdir(parents=True, exist_ok=True)
                else:
                    filename.parent.mkdir(parents=True, exist_ok=True)
                    data = package.extractfile(member).read()
                    filename.write_bytes(data)
                    filename.chmod(member.mode & 0o777)
                    files['/'.join(parts)] = hashlib.sha256(data).hexdigest()
        target.rename(tree)
        save_json(tree.with_suffix('.files.json'), files)
    return verify_connect(source)


def build_tools():
    tools = {name: shutil.which(name) for name in ('node', 'npm', 'go', 'pnpm')}
    missing = [name for name, command in tools.items() if not command]
    if missing:
        raise ValueError('需要 Node.js >=22.19（含 npm）、Go >=1.25 和 pnpm。缺少 ' + '、'.join(missing) + '。')
    return tools


def clean_installation(source=SOURCE):
    """Called with the source lock held; never clean caller/runtime state."""
    workspaces = json.loads((source / 'package.json').read_text()).get('workspaces', [])
    paths = ['node_modules', '.build/dependencies', '.build/cache', '.build/tmp', '.build/bin', '.build/webchat']
    paths.extend(str(Path(workspace) / 'node_modules') for workspace in workspaces)
    targets = []
    caller = Path.cwd().resolve()
    for name in paths:
        target = source / name
        # Resolve parents before mutation; a dependency symlink itself is safe
        # to unlink, but its external destination must never be traversed.
        local(source, str(Path(name).parent))
        if target == caller or target in caller.parents:
            raise ValueError('当前目录位于待清理依赖或产物内；请切换到源码根或独立运行目录再清理')
        targets.append(target)
    print('正在清理源码目录的依赖、缓存和构建产物，保留实例数据及下载归档。', flush=True)
    for target in targets:
        if target.is_symlink() or target.is_file():
            target.unlink()
        elif target.is_dir():
            # Go's module cache has read-only directories. Only change directory
            # permissions; pnpm may hard-link files to shared content stores.
            target.chmod(0o700)
            for folder, directories, _files in os.walk(target, followlinks=False):
                for name in directories:
                    directory = Path(folder) / name
                    if not directory.is_symlink():
                        directory.chmod(0o700)
            shutil.rmtree(target)


def install_dependencies(source=SOURCE, clean=False):
    memory_package = source / 'core/bernard-mem/package.json'
    if not memory_package.is_file() or json.loads(memory_package.read_text()).get('name') != '@bernard/mem':
        raise ValueError('缺少 core/bernard-mem 子模块源码；请初始化子模块或使用包含完整子模块的源码包')
    tools = build_tools()
    env = source_environment(source)
    with (source / '.build/build.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if clean:
            clean_installation(source)
            env = source_environment(source)
        print('正在安装 Bernard 的 npm 依赖。', flush=True)
        subprocess.run([tools['npm'], 'ci'], cwd=source, env=env, check=True)
        subprocess.run([tools['npm'], 'run', 'build:memory'], cwd=source, env=env, check=True)
        print('正在准备原版 pi-connect 源码及其 Go 和 Web 依赖。', flush=True)
        tree = fetch_connect(source)
        subprocess.run([tools['go'], 'mod', 'download'], cwd=tree, env=env, check=True)
        subprocess.run([tools['pnpm'], 'install', '--frozen-lockfile', '--ignore-scripts', '--store-dir', str(source / '.build/cache/pnpm-store')], cwd=tree / 'web', env=env, check=True)


def clean_dependencies(source=SOURCE):
    local(source, '.build').mkdir(parents=True, exist_ok=True)
    with local(source, '.build', 'build.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        clean_installation(source)


def connect_binary(source=SOURCE):
    return source / '.build/bin/pi-connect'


def build(source=SOURCE):
    """Build once per source checkout, independently of runtime configuration."""
    tools = build_tools()
    tree = verify_connect(source)
    if not (tree / 'web/node_modules').is_dir():
        raise ValueError('缺少 Web 依赖；请先执行源码目录的 install.sh')
    env = source_environment(source)
    with (source / '.build/build.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print('正在构建 Bernard Webchat。', flush=True)
        subprocess.run([tools['npm'], 'run', 'build', '--workspace', 'connect/webchat'], cwd=source, env=env, check=True)
        print('正在构建 pi-connect 与原版 Web 页面。', flush=True)
        subprocess.run([tools['pnpm'], 'exec', 'tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', str(source / '.build/cache/pi-connect.tsbuildinfo')], cwd=tree / 'web', env=env, check=True)
        subprocess.run([tools['pnpm'], 'exec', 'vite', 'build'], cwd=tree / 'web', env=env, check=True)
        temporary = connect_binary(source).with_suffix('.new')
        subprocess.run([tools['go'], 'build', '-o', str(temporary), './cmd/pi-connect'], cwd=tree, env=env, check=True)
        temporary.replace(connect_binary(source))
        save_json(connect_binary(source).with_suffix('.origin.json'), {
            'commit': connect_pin(source)['commit'],
            'archive_sha256': connect_pin(source)['sha256'],
        })


def run_installation(*, clean=False, clean_only=False, dependencies_only=False):
    try:
        if clean_only:
            clean_dependencies()
            print('清理完成。未下载、安装或构建，实例数据已保留。')
            return
        install_dependencies(clean=clean)
        if dependencies_only:
            print('npm、Go 和 Web 依赖已安装到源码目录。')
            return
        build()
    except KeyboardInterrupt:
        print('已取消安装。', file=sys.stderr)
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        print('Bernard 安装失败。' + str(error), file=sys.stderr)
        raise SystemExit(1) from None
    print('Bernard 安装和构建完成。')
    print(f'请在运行目录执行 {shell_quote(str(SOURCE / "start.sh"))}。')
    print('首次使用时，先加 --init 生成配置，填写 config/.env 中的模型设置；可直接启动仅用 Webchat，也可按需加 --setup-im 接入 IM。')
    print('启用 IM 时，启动加 --with-ui 可同时启动本机 Webchat。')


def install_main(argv):
    parser = argparse.ArgumentParser(
        prog='install.sh',
        description='安装 Bernard 依赖并构建原版 pi-connect、其 Web 页面和 Bernard Webchat。',
        epilog='依赖和构建产物保存在源码目录。清理前请先停止使用这份源码的实例。',
        allow_abbrev=False,
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--clean', action='store_true', help='清理依赖、缓存和构建产物，再安装并构建')
    mode.add_argument('--clean-only', action='store_true', help='仅清理依赖、缓存和构建产物，保留实例数据')
    args = parser.parse_args(argv)
    os.umask(0o077)
    run_installation(clean=args.clean, clean_only=args.clean_only)


def json_health(path):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(1)
        sock.connect(str(path))
        sock.sendall(b'{"op":"health"}\n')
        return json.loads(sock.makefile('rb').readline(200000)).get('ok') is True


def foreground_stdout():
    # A background job can inherit a TTY too; only the controlling terminal's
    # foreground process group may receive the login link.
    try:
        return os.isatty(1) and os.tcgetpgrp(1) == os.getpgrp()
    except OSError:
        return False


AUTOSTART_VISITED_ENV = 'BERNARD_AUTOSTART_VISITED'
AUTOSTART_STRIP_EXACT = {'PI_CODING_AGENT_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CC_PROJECT', 'CC_SESSION_KEY'}


def parse_autostart_visited(base_env=None):
    raw = (os.environ if base_env is None else base_env).get(AUTOSTART_VISITED_ENV, '')
    if not raw:
        return set()
    try:
        items = json.loads(raw)
    except ValueError:
        return set()
    if not isinstance(items, list):
        return set()
    return {str(Path(item).resolve()) for item in items if isinstance(item, str) and os.path.isabs(item)}


def branch_autostart_env(parent_root, visited, base_env=None):
    src = os.environ if base_env is None else base_env
    child_env = {
        k: v for k, v in src.items()
        if not k.startswith('BERNARD_') and k not in AUTOSTART_STRIP_EXACT
    }
    chain = sorted(set(visited) | {str(Path(parent_root).resolve())})
    child_env[AUTOSTART_VISITED_ENV] = json.dumps(chain)
    return child_env


def stop_process_groups(procs, *, timeout=10):
    for proc in reversed(procs):
        if proc.poll() is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                os.killpg(proc.pid, signal.SIGTERM)
    for proc in reversed(procs):
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError, OSError):
                os.killpg(proc.pid, signal.SIGKILL)
            with contextlib.suppress(OSError):
                proc.wait()


def start_autostart_branches(root, instances_cfg, logs, *, source=SOURCE, stop_flag=lambda: False,
                             branch_timeout=25.0, probe_health=json_health, popen=subprocess.Popen, base_env=None):
    """Start enabled+autostart branch instances in --branch-only mode, reusing already-healthy ones."""
    state = root / '.bernard'
    visited = parse_autostart_visited(base_env) | {str(Path(root).resolve())}
    child_env = branch_autostart_env(root, visited, base_env)
    managed, reused, pending = [], [], []

    for item in instances_cfg.get('instances', []):
        if not item.get('enabled', True) or not item.get('autostart', False):
            continue
        cid = item['id']
        sock_path = Path(item['transport']['socket'])
        run_root_str = item.get('run_root') or derive_branch_run_root(str(sock_path))
        if not run_root_str:
            print(f'警告：分支实例 {cid} 缺少 run_root，跳过自动拉起（主实例继续运行）', file=sys.stderr, flush=True)
            continue
        child_root = Path(run_root_str).resolve()
        if str(child_root) in visited:
            print(f'警告：跳过循环自启的分支实例：{cid}（{child_root}）', file=sys.stderr, flush=True)
            continue
        try:
            if probe_health(sock_path):
                print(f'复用已运行的分支实例：{cid}（{child_root}）', flush=True)
                reused.append((cid, str(child_root)))
                continue
        except (OSError, ValueError):
            pass
        if not (child_root / 'config' / '.env').is_file():
            print(f'警告：分支实例 {cid} 启动失败：缺少 {child_root / "config/.env"}（主实例继续运行）', file=sys.stderr, flush=True)
            continue
        log_path = state / 'logs' / f'branch-instance-{cid}.log'
        log_path.parent.mkdir(parents=True, exist_ok=True)
        output = log_path.open('ab')
        logs.append(output)
        command = [sys.executable, str(source / 'core/launcher/main.py'), '--branch-only']
        try:
            proc = popen(command, cwd=child_root, env=child_env, stdin=subprocess.DEVNULL,
                         stdout=output, stderr=output, start_new_session=True)
        except OSError as error:
            print(f'警告：分支实例 {cid} 启动失败：{error}（主实例继续运行）', file=sys.stderr, flush=True)
            continue
        pending.append((cid, child_root, sock_path, proc, log_path))

    deadline = time.monotonic() + max(0.0, float(branch_timeout))
    while pending and time.monotonic() < deadline and not stop_flag():
        still_pending = []
        for cid, child_root, sock_path, proc, log_path in pending:
            code = proc.poll()
            if code is not None:
                print(f'警告：分支实例 {cid} 启动失败（退出码 {code}）；请查看 {log_path}（主实例继续运行）', file=sys.stderr, flush=True)
                continue
            healthy = False
            try:
                healthy = bool(probe_health(sock_path))
            except (OSError, ValueError):
                healthy = False
            if healthy:
                print(f'已自动拉起分支实例：{cid}（{child_root}）', flush=True)
                managed.append((cid, proc, log_path))
            else:
                still_pending.append((cid, child_root, sock_path, proc, log_path))
        pending = still_pending
        if pending and time.monotonic() < deadline and not stop_flag():
            time.sleep(0.2)

    if pending:
        timed_out_procs = []
        for cid, _child_root, _sock_path, proc, log_path in pending:
            timed_out_procs.append(proc)
            if not stop_flag():
                print(f'警告：分支实例 {cid} 启动超时未就绪；请查看 {log_path}（主实例继续运行）', file=sys.stderr, flush=True)
        stop_process_groups(timed_out_procs, timeout=5)

    return managed, reused


def read_profile_switch_request(root):
    filename = local(root, '.bernard', 'agent', 'profile-switch-request.json')
    if not filename.exists() and not filename.is_symlink():
        return None
    info = filename.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 16384:
        filename.unlink(missing_ok=True)
        return None
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        filename.unlink(missing_ok=True)
        return None
    filename.unlink(missing_ok=True)
    if not isinstance(data, dict) or data.get('version') != 1:
        return None
    request_id = data.get('request_id')
    to_profile = data.get('to_profile')
    route = data.get('route')
    if not isinstance(request_id, str) or not request_id.strip() or not isinstance(route, str) or not route.strip():
        return None
    try:
        validate_instance_profile_name(to_profile)
    except ValueError:
        return None
    web_subject = data.get('web_subject')
    if web_subject is not None and not isinstance(web_subject, str):
        web_subject = None
    return {
        'request_id': request_id.strip(),
        'from_profile': str(data.get('from_profile') or BASE_INSTANCE_PROFILE),
        'to_profile': to_profile,
        'route': route.strip(),
        'web_subject': web_subject,
    }


def supervise(root, values, env, config, *, with_ui=False, local_html_preview=False, branch_only=False,
              autostart_branches=True, branch_timeout=25.0, active_profile=BASE_INSTANCE_PROFILE, source=SOURCE):
    state = root / '.bernard'
    if branch_only and with_ui:
        raise ValueError('--branch-only 不能与 --with-ui 同时使用')
    channels = [] if branch_only else channel_configs(values, source)
    has_im = bool(channels)
    ui_targets = () if branch_only else (tuple(UI_SERVICES) if with_ui else (('webchat',) if not has_im else ()))
    if ui_targets:
        missing = [UI_SERVICES[name][0] for name in ui_targets if not values.get(UI_SERVICES[name][0])]
        if missing:
            if with_ui:
                raise ValueError('--with-ui 需要在 config/.env 中配置 ' + '、'.join(missing) + '（start.sh --init 新建配置时会自动生成）')
            raise ValueError('未配置 IM 渠道时默认以 Webchat 模式启动，需要在 config/.env 中配置 ' + '、'.join(missing) + '（start.sh --init 新建配置时会自动生成）')
    binary = None
    if not branch_only and has_im:
        binary = Path(values.get('BERNARD_CONNECT_BINARY') or connect_binary(source))
        if not binary.is_absolute():
            binary = root / binary
        if not binary.is_file():
            raise ValueError('缺少 Connect 可执行文件；请先执行源码目录的 install.sh')
        if not values.get('BERNARD_CONNECT_BINARY'):
            marker = binary.with_suffix('.origin.json')
            origin = json.loads(marker.read_text()) if marker.is_file() else {}
            if origin.get('commit') != connect_pin(source)['commit']:
                raise ValueError('pi-connect 构建来源不匹配；请重新执行源码目录的 install.sh')
    elif branch_only:
        if not values.get('BERNARD_UPSTREAM_TOKEN'):
            raise ValueError('--branch-only 模式要求配置 BERNARD_UPSTREAM_TOKEN')
    for sock in (state / 'agent/broker.sock',):
        if len(os.fsencode(sock)) > 100:
            raise ValueError('运行目录路径过长，无法创建 Unix socket；请选用更短的运行路径')
    core_children, core_logs = [], []
    ui_children, ui_logs = [], []
    managed_branches, reused_branches = [], []
    stopping = False
    ui_logins = {}
    current_profile = active_profile or BASE_INSTANCE_PROFILE
    current_values, current_env, current_config = values, env, config

    def stop(*_):
        nonlocal stopping
        stopping = True

    def spawn_in(target_children, target_logs, name, command, process_env, *, show_address=False, pass_fds=()):
        output = (state / 'logs' / (name + '.log')).open('ab')
        target_logs.append(output)
        child = subprocess.Popen(command, cwd=root, env=process_env, stdin=subprocess.DEVNULL,
                                 stdout=None if show_address else output, stderr=output, start_new_session=True,
                                 pass_fds=pass_fds)
        target_children.append((name, child))
        return child

    def wait_for(check, name, watched):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline and not stopping:
            if any(p.poll() is not None for _, p in watched):
                raise RuntimeError('启动进程退出；请检查运行目录 .bernard/logs')
            try:
                if check():
                    return
            except (OSError, ValueError, http.client.HTTPException):
                pass
            time.sleep(.2)
        raise RuntimeError(name + ' 未就绪；请检查运行目录 .bernard/logs')

    def branch_status_meta():
        meta = {cid: {'pid': proc.pid, 'managed': True} for cid, proc, _ in managed_branches}
        for cid, child_root in reused_branches:
            meta[cid] = {'managed': False, 'reused': True, 'run_root': child_root}
        return meta

    def write_launcher_state(cur_profile):
        save_json(state / 'launcher.json', {
            'pid': os.getpid(), 'run_root': str(root),
            'mode': 'branch-only' if branch_only else ('full' if has_im else 'webchat-only'),
            'active_profile': cur_profile,
            'children': {n: p.pid for n, p in [*core_children, *ui_children]},
            'branch_instances': branch_status_meta(),
        })

    def stop_core():
        nonlocal core_children, core_logs, managed_branches, reused_branches
        stop_process_groups([child for _, child in core_children], timeout=10)
        stop_process_groups([proc for _, proc, _ in managed_branches], timeout=10)
        for output in core_logs:
            output.close()
        core_children, core_logs = [], []
        managed_branches, reused_branches = [], []

    def start_core(cur_values, cur_env, cur_config, cur_profile):
        nonlocal managed_branches, reused_branches
        node = shutil.which('node')
        spawn_in(core_children, core_logs, 'broker',
                 [node, '--experimental-strip-types', str(source / 'core/agent/runtime/broker.ts')],
                 {**cur_env, 'BERNARD_ROLE': 'worker'})
        wait_for(lambda: json_health(state / 'agent/broker.sock'), 'Broker', core_children)
        a2a_cfg_file = state / 'config/a2a-server.json'
        if a2a_cfg_file.is_file() and cur_env.get('BERNARD_A2A_INGRESS_TOKEN') and not stopping:
            a2a_meta = json.loads(a2a_cfg_file.read_text(encoding='utf-8'))
            a2a_env = {key: cur_env[key] for key in ('PATH', 'LANG', 'LC_ALL', 'TERMUX_VERSION', 'PREFIX', 'BERNARD_INSTANCE_NAME') if key in cur_env}
            a2a_env['BERNARD_A2A_INGRESS_TOKEN'] = cur_env['BERNARD_A2A_INGRESS_TOKEN']
            spawn_in(core_children, core_logs, 'a2a-server',
                     [node, str(source / 'connect/a2a-server/bin/a2a-server.mjs'), str(a2a_cfg_file)],
                     a2a_env)

            def a2a_ready():
                host = a2a_meta.get('host', '127.0.0.1')
                probe_host = '127.0.0.1' if host in ('0.0.0.0', '') else '::1' if host == '::' else host
                conn = http.client.HTTPConnection(probe_host, int(a2a_meta.get('port', 9845)), timeout=1)
                try:
                    conn.request('GET', '/health')
                    response = conn.getresponse()
                    result = json.loads(response.read())
                    return response.status == 200 and result.get('ok') is True
                finally:
                    conn.close()

            wait_for(a2a_ready, 'A2A Server', core_children)
        if autostart_branches and not stopping:
            instances_cfg = branch_instances_config(root, cur_profile)
            managed_branches, reused_branches = start_autostart_branches(
                root, instances_cfg, core_logs, source=source, stop_flag=lambda: stopping, branch_timeout=branch_timeout
            )
        if not branch_only and has_im:
            connect_env = {**cur_env, 'BERNARD_ROLE': 'front'}
            connect_env.pop('BERNARD_UPSTREAM_TOKEN', None)
            connect_env.pop('BERNARD_A2A_INGRESS_TOKEN', None)
            spawn_in(core_children, core_logs, 'connect', [str(binary), '--config', str(cur_config)], connect_env)

            def web_ready():
                host = cur_values.get('BERNARD_WEB_HOST', '127.0.0.1')
                probe_host = '127.0.0.1' if host in ('0.0.0.0', '') else '::1' if host == '::' else host
                conn = http.client.HTTPConnection(probe_host, positive(cur_values, 'BERNARD_WEB_PORT', 9820), timeout=1)
                try:
                    conn.request('GET', '/api/v1/status', headers={'Authorization': 'Bearer ' + cur_values['BERNARD_WEB_TOKEN']})
                    response = conn.getresponse()
                    result = json.loads(response.read())
                    return response.status == 200 and result.get('ok') is True
                finally:
                    conn.close()

            wait_for(web_ready, 'Web/main', core_children)

    def read_profile_summary():
        meta_file = state / 'agent/active-profile.json'
        if not meta_file.is_file():
            return {}
        try:
            meta = json.loads(meta_file.read_text(encoding='utf-8'))
            return {
                'active_profile': meta.get('active_profile'),
                'main_model': meta.get('main_model'),
                'main_api': meta.get('main_api'),
                'main_thinking': meta.get('main_thinking'),
                'default_executor': meta.get('default_executor'),
                'allowed_branch_executors': meta.get('allowed_branch_executors'),
            }
        except (OSError, ValueError):
            return {}

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        (state / 'agent/profile-switch-request.json').unlink(missing_ok=True)
        start_core(current_values, current_env, current_config, current_profile)
        if not branch_only and ui_targets:
            node = shutil.which('node')
            # Both CLIs read their own token and port from --root config/.env.
            # Pass no UI credentials through the broker/model environment.
            ui_env = {key: current_env[key] for key in ('PATH', 'LANG', 'LC_ALL', 'TERMUX_VERSION', 'PREFIX') if key in current_env}
            for name in ui_targets:
                command = [node, str(source / f'connect/{name}/bin/{name}.mjs'), '--root', str(root)]
                if name == 'webchat' and local_html_preview:
                    command.append('--local-html-preview')
                if foreground_stdout():
                    with contextlib.suppress(OSError):
                        ui_logins[name], request = socket.socketpair()
                    if name in ui_logins:
                        with request:
                            ui_logins[name].setblocking(False)
                            command.extend(('--launcher-login-fd', str(request.fileno())))
                            spawn_in(ui_children, ui_logs, name, command, ui_env, show_address=True, pass_fds=(request.fileno(),))
                        continue
                spawn_in(ui_children, ui_logs, name, command, ui_env, show_address=True)
        write_launcher_state(current_profile)
        profile_label = f'，profile：{current_profile}' if current_profile != BASE_INSTANCE_PROFILE else ''
        if branch_only:
            print(f"Bernard 已启动（branch-only 模式，实例：{instance_name(current_values)}{profile_label}）：{state / 'agent/broker.sock'}", flush=True)
            print('未启动 IM/pi-connect 或 Webchat；仅受理上级 Bernard 实例的分支调用。', flush=True)
            print('运行数据目录：' + str(root) + '；Ctrl+C 停止本实例。', flush=True)
        else:
            if has_im:
                print(f"Bernard 已启动（实例：{instance_name(current_values)}{profile_label}）：http://{current_values.get('BERNARD_WEB_HOST', '127.0.0.1')}:{positive(current_values, 'BERNARD_WEB_PORT', 9820)}", flush=True)
                print('Web 使用 config/.env 中的 BERNARD_WEB_TOKEN 登录；main 在首次消息时启动原生 Pi 会话。', flush=True)
            else:
                webchat_port = positive(current_values, 'BERNARD_WEBCHAT_PORT', 9840, 65535)
                print(f"Bernard 已启动（Webchat 模式，未启用 IM，实例：{instance_name(current_values)}{profile_label}）：http://127.0.0.1:{webchat_port}", flush=True)
                print('未启动 IM/pi-connect；Webchat 使用 config/.env 中的 BERNARD_WEBCHAT_TOKEN 登录。main 在首次消息时启动原生 Pi 会话。', flush=True)
            print('运行数据目录：' + str(root) + '；Ctrl+C 停止本实例。', flush=True)
        if (state / 'config/a2a-server.json').is_file():
            a2a_info = json.loads((state / 'config/a2a-server.json').read_text(encoding='utf-8'))
            print(f"A2A Server：http://{a2a_info.get('host', '127.0.0.1')}:{a2a_info.get('port', 9845)}（Agent Card：/.well-known/agent-card.json）", flush=True)
        while not stopping:
            for name, child in ui_children:
                if child.poll() is not None:
                    raise RuntimeError(f'{name} 已退出；请查看 .bernard/logs/{name}.log')
            exited_core = [(name, child.poll()) for name, child in core_children if child.poll() is not None]
            if exited_core:
                broker_switch = any(name == 'broker' and code == PROFILE_SWITCH_EXIT_CODE for name, code in exited_core)
                switch_request = read_profile_switch_request(root) if broker_switch else None
                if not switch_request:
                    first_name = exited_core[0][0]
                    raise RuntimeError(f'{first_name} 已退出；请查看 .bernard/logs/{first_name}.log')
                target_profile = switch_request['to_profile']
                previous_profile = current_profile
                print(f"收到配置切换请求：{previous_profile} -> {target_profile}，正在重载核心服务...", flush=True)
                stop_core()
                if stopping:
                    break
                try:
                    next_values = load_profile_env(root, target_profile)
                    next_env, next_config = prepare(root, next_values, source=source, branch_only=branch_only, profile=target_profile)
                    start_core(next_values, next_env, next_config, target_profile)
                    write_active_profile(root, target_profile)
                    current_profile = target_profile
                    current_values, current_env, current_config = next_values, next_env, next_config
                    write_launcher_state(current_profile)
                    save_json(state / 'agent/profile-switch-result.json', {
                        'version': 1,
                        'request_id': switch_request['request_id'],
                        'ok': True,
                        'rolled_back': False,
                        'from_profile': previous_profile,
                        'to_profile': target_profile,
                        'active_profile': current_profile,
                        'route': switch_request['route'],
                        **({'web_subject': switch_request['web_subject']} if switch_request.get('web_subject') else {}),
                        'summary': read_profile_summary(),
                        'completed_at': int(time.time() * 1000),
                    })
                    print(f"配置切换完成：当前激活 profile = {current_profile}", flush=True)
                except Exception as switch_error:
                    print(f"配置切换至 {target_profile} 失败（{switch_error}），正在自动回滚至 {previous_profile}...", file=sys.stderr, flush=True)
                    stop_core()
                    if stopping:
                        break
                    prev_values = load_profile_env(root, previous_profile)
                    prev_env, prev_config = prepare(root, prev_values, source=source, branch_only=branch_only, profile=previous_profile)
                    start_core(prev_values, prev_env, prev_config, previous_profile)
                    write_active_profile(root, previous_profile)
                    current_values, current_env, current_config = prev_values, prev_env, prev_config
                    write_launcher_state(current_profile)
                    save_json(state / 'agent/profile-switch-result.json', {
                        'version': 1,
                        'request_id': switch_request['request_id'],
                        'ok': False,
                        'rolled_back': True,
                        'from_profile': previous_profile,
                        'to_profile': target_profile,
                        'active_profile': current_profile,
                        'route': switch_request['route'],
                        **({'web_subject': switch_request['web_subject']} if switch_request.get('web_subject') else {}),
                        'error': str(switch_error)[:500],
                        'summary': read_profile_summary(),
                        'completed_at': int(time.time() * 1000),
                    })
                    print(f"已自动回滚至 profile = {current_profile}", file=sys.stderr, flush=True)
                continue
            alive_branches = []
            for cid, proc, log_path in managed_branches:
                code = proc.poll()
                if code is not None:
                    print(f'警告：分支实例 {cid} 已退出（退出码 {code}）；请查看 {log_path}（主实例继续运行）', file=sys.stderr, flush=True)
                else:
                    alive_branches.append((cid, proc, log_path))
            managed_branches = alive_branches
            for name, login in list(ui_logins.items()):
                try:
                    ready = login.recv(1)
                except BlockingIOError:
                    continue
                except OSError:
                    ready = b''
                if ready == b'?' and not stopping and foreground_stdout():
                    with contextlib.suppress(OSError):
                        login.sendall(b'+')
                login.close()
                del ui_logins[name]
            time.sleep(.3)
    finally:
        for login in ui_logins.values():
            login.close()
        stop_core()
        stop_process_groups([child for _, child in ui_children], timeout=10)
        for output in ui_logs:
            output.close()
        (state / 'launcher.json').unlink(missing_ok=True)


def initialize(root, source=SOURCE):
    """Create the editable template once, without reading secrets or dependencies."""
    template = (source / '.env.template').read_text(encoding='utf-8')
    migrate_config(root)
    local(root, 'config').mkdir(exist_ok=True, mode=0o700)
    filename = local(root, 'config', '.env')
    try:
        with filename.open('x', encoding='utf-8') as output:
            for key in INIT_TOKENS:
                template = template.replace(key + '=\n', key + '=' + secrets.token_urlsafe(32) + '\n')
            output.write(template)
    except FileExistsError:
        print('已有 config/.env，已保留：' + str(filename))
    else:
        print('已生成配置模板：' + str(filename))
    instance_documents(root, source)
    print('角色能力：config/agents.json；MCP 定义：config/mcp.json；可选技能：config/skills/。')
    print('身份与偏好模板：Bernard/SOUL.md、Bernard/USER.md；环境描述：Bernard/ENVIRONMENT.md（自动检测＋可选补充）。')
    print('请填写模型配置；可直接启动仅用 Webchat，或按需执行 start.sh --setup-im 引导接入 IM。新建 config/.env 已生成随机访问码：' + '、'.join(INIT_TOKENS) + '。')
    print('Pi branch 配置 config/pi-branch.json 在首次启动时按主模型配置生成，可单独修改。')
    print('先执行源码 install.sh 完成安装和构建；填写后执行 start.sh --check，再无参数启动。')


def main():
    parser = argparse.ArgumentParser(prog='start.sh', description=__doc__)
    parser.add_argument('--clean', action='store_true', help='with --install: clean source dependencies and build artifacts before reinstalling; preserve runtime data')
    parser.add_argument('--clean-only', action='store_true', help='only clean source dependencies and build artifacts; do not download, install or build')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--with-ui', action='store_true', help='正常启动 Bernard，并同时启动本机 Webchat（未配置 IM 时不启动 pi-connect）')
    modes.add_argument('--branch-only', action='store_true', help='仅启动核心 broker 作为上级 Bernard 的领域分支实例，不启动 IM/pi-connect 或 Webchat')
    modes.add_argument('--init', action='store_true', help='create config/.env and instance identity/environment documents; preserve user configuration')
    modes.add_argument('--check', action='store_true', help='validate config/.env and pinned dependencies without writing state')
    modes.add_argument('--prepare', action='store_true', help='write module configurations without starting processes')
    modes.add_argument('--setup-im', nargs='?', const='menu', metavar='PLATFORM', help='configure an original Connect IM channel; QR where supported, then one-time owner/chat pairing')
    modes.add_argument('--native', choices=('codex', 'claude', 'agy', 'pi'), help='run an original CLI with this instance native configuration; pass CLI arguments after --')
    modes.add_argument('--install', action='store_true', help='install dependencies and build ready-to-run Connect/Web beside source; no runtime configuration required')
    modes.add_argument('--install-deps', action='store_true', help='install npm, Go and Web dependencies beside source; no runtime configuration required')
    modes.add_argument('--profile-list', action='store_true', help='列出可用配置预设（config/profiles/）及当前激活项')
    parser.add_argument('--profile', metavar='NAME', default=None,
                        help='指定本次启动、检查或准备使用的配置预设（base 或 config/profiles/<NAME>）')
    parser.add_argument('--local-html-preview', action='store_true',
                        help='仅与 --with-ui 一起使用：为本次启动的本机 Webchat 开启自包含单页 HTML 预览（默认关闭）')
    parser.add_argument('--no-branches', action='store_true',
                        help='启动时不自动拉起 config/branch-instances.json 中声明 autostart 的下级分支实例')
    parser.add_argument('native_args', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.local_html_preview and not args.with_ui:
        parser.error('--local-html-preview 需要 --with-ui；请执行 start.sh --with-ui --local-html-preview')
    if args.no_branches and (args.clean or args.clean_only or args.init or args.check or args.prepare or args.install or args.install_deps or args.setup_im or args.native or args.profile_list):
        parser.error('--no-branches 仅在启动实例时使用')
    if args.profile is not None and (args.clean or args.clean_only or args.init or args.install or args.install_deps or args.setup_im or args.profile_list):
        parser.error('--profile 仅用于启动、--check、--prepare 或 --native')
    if args.clean_only and (args.clean or args.init or args.check or args.prepare or args.install_deps or args.setup_im or args.native or args.with_ui or args.branch_only or args.profile_list):
        parser.error('--clean-only 不能与其他操作同时使用')
    if args.native_args and not args.native:
        parser.error('CLI 参数只能与 --native 同时使用')
    if args.clean and not args.install:
        parser.error('--clean 仅用于安装；请执行 install.sh --clean')
    os.umask(0o077)
    root = Path.cwd().resolve()
    if args.native:
        run_native(root, args.native, args.native_args, profile=args.profile)
        return
    if args.clean_only or args.install or args.install_deps:
        run_installation(clean=args.clean, clean_only=args.clean_only, dependencies_only=args.install_deps)
        return
    if args.init:
        initialize(root)
        return
    if args.check or args.profile_list:
        if legacy_config_moves(root):
            raise ValueError('检测到旧位置配置；请停止实例后执行 start.sh --init 迁入 config/，再检查')
    else:
        migrate_config(root)
    filename = local(root, 'config', '.env')
    if not filename.is_file():
        raise ValueError('当前执行目录缺少 config/.env；请先执行 start.sh --init 生成模板后填写')
    if args.profile_list:
        active = read_active_profile(root)
        print(f'当前激活配置预设：{active}')
        for name in list_instance_profiles(root):
            marker = '*' if name == active else ' '
            info = summarize_instance_profile(root, name)
            if info.get('valid'):
                executors = ', '.join(info['allowed_branch_executors'])
                print(f"{marker} {name}  main={info['main_model']} ({info['main_api']}, thinking={info['main_thinking']})  default_executor={info['default_executor']} [{executors}]")
            else:
                print(f"{marker} {name}  [无效：{info.get('error', 'unknown')}]")
        return
    if args.setup_im:
        setup_im(root, read_env(filename), args.setup_im)
        return
    current_active = read_active_profile(root)
    selected_profile = validate_instance_profile_name(args.profile) if args.profile is not None else current_active
    if selected_profile != BASE_INSTANCE_PROFILE:
        instance_profile_dir(root, selected_profile)
    values = load_profile_env(root, selected_profile)
    existing = pi_branch_file(root, selected_profile)
    checked_branch = read_pi_branch(root, selected_profile) if existing.exists() or existing.is_symlink() else None
    validate(values, checked_branch, branch_only=args.branch_only)
    checked_profiles = model_profiles(root, values, checked_branch, selected_profile)
    checked_policy = execution_policy(root, profile=selected_profile)
    checked_instances = branch_instances_config(root, selected_profile)
    checked_runners = remote_runners_config(root, selected_profile)
    a2a_server_config(root, values, selected_profile)
    collect_profile_native_overlays(root, selected_profile)
    require_dependencies()
    if args.check:
        check_pi_oauth_credentials(root, role_models(values, checked_branch), selected_profile)
        check_main_prompts()
        check_capabilities(root, values, profile=selected_profile)
        check_native_executors(root, profile=selected_profile)
        if local(root, '.bernard', 'docs').exists():
            check_handbook_projection(root)
        if selected_profile == current_active and local(root, '.bernard', 'config', 'instance.json').exists():
            check_instance_display_projection(root, values)
        profile_suffix = f'；profile：{selected_profile}' if selected_profile != BASE_INSTANCE_PROFILE else ''
        print('配置与依赖检查通过；运行根目录：' + str(root) + profile_suffix)
        return
    local(root, '.bernard').mkdir(exist_ok=True, mode=0o700)
    with local(root, '.bernard', 'launcher.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('此运行目录已有 Bernard 实例') from None
        env, config = prepare(root, values, branch_only=args.branch_only, profile=selected_profile,
                              _prechecked=(checked_branch, checked_profiles, checked_policy, checked_instances, checked_runners))
        if args.profile is not None:
            write_active_profile(root, selected_profile)
        if args.prepare:
            print('模块配置已生成：' + str(config.parent))
        else:
            supervise(root, values, env, config, with_ui=args.with_ui, local_html_preview=args.local_html_preview,
                      branch_only=args.branch_only, autostart_branches=not args.no_branches,
                      active_profile=selected_profile)


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['--install-script']:
            install_main(sys.argv[2:])
        else:
            main()
    except KeyboardInterrupt:
        print('已取消；运行配置未被重置。', file=sys.stderr)
        raise SystemExit(130)
    except (ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        print('Bernard 启动失败：' + str(error), file=sys.stderr)
        raise SystemExit(1)
