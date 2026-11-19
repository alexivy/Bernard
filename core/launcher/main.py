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
import getpass
from urllib.request import urlopen
from urllib.parse import urlsplit

SOURCE = Path(__file__).resolve().parents[2]
PLUGIN_VERSIONS = {
    '@earendil-works/pi-coding-agent': '1.5.2',
    '@bacnh85/pi-a2a': '0.9.0',
    '@tintinweb/pi-subagents': '0.25.0',
    'pi-openai-toolkit': '0.25.2',
    'pi-death-loop-guard': '0.1.2',
}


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
        reader = source / '.build/bin/im-config'
        if not reader.is_file():
            raise ValueError('缺少配置读取工具；请重新执行 install.sh')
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
                    result = subprocess.run([str(reader), str(config)], capture_output=True, text=True, check=True)
                    platforms = json.loads(result.stdout)
                    created = next(item for item in platforms if item['type'] in catalog)
                    name = created['type']
                    options.update(created['options'])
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


MODEL_ROLES = ('MAIN', 'ROUTER', 'IHUB', 'BRANCH', 'A2A')
MODEL_DEFAULTS = {'BASE_URL': '', 'MODEL': '', 'API_KEY': '', 'API': 'openai-responses',
                  'THINKING': 'low', 'CONTEXT_WINDOW': '128000', 'MAX_OUTPUT_TOKENS': '16384'}
# Pi branch settings live in config/pi-branch.json; .env holds no BRANCH keys.
PI_BRANCH_MODEL_FIELDS = {'BASE_URL': 'base_url', 'API_KEY': 'api_key', 'MODEL': 'model', 'API': 'api',
                          'THINKING': 'thinking', 'CONTEXT_WINDOW': 'context_window', 'MAX_OUTPUT_TOKENS': 'max_output_tokens'}
PI_BRANCH_LIMIT_FIELDS = {'heap_mb': 192, 'image_budget': {}}
PI_BRANCH_LEGACY_ENV = re.compile(r'BERNARD_(?:BRANCH_.+|PI_BRANCH_HEAP_MB|PI_IMAGE_BUDGET_JSON)')


def shared_model(values, role):
    return {key: values.get('BERNARD_' + role + '_' + key) or values.get('BERNARD_' + key) or default
            for key, default in MODEL_DEFAULTS.items()}


def pi_branch_file(root):
    return local(root, 'config', 'pi-branch.json')


def read_pi_branch(root):
    filename = pi_branch_file(root)
    if filename.is_symlink() or not filename.is_file() or filename.stat().st_size > 65536:
        raise ValueError('config/pi-branch.json 必须是至多64KiB的普通文件')
    if filename.stat().st_mode & 0o077:
        raise ValueError('config/pi-branch.json 含 API Key，权限必须为 0600')
    try:
        data = json.loads(filename.read_text(encoding='utf-8'))
    except ValueError:
        raise ValueError('config/pi-branch.json 不是有效 JSON') from None
    allowed = set(PI_BRANCH_MODEL_FIELDS.values()) | set(PI_BRANCH_LIMIT_FIELDS)
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError('config/pi-branch.json 只允许字段：' + '、'.join(sorted(allowed)))
    return data


def ensure_pi_branch(root, values):
    """Create the Pi branch file once from the shared model settings."""
    filename = pi_branch_file(root)
    if filename.exists() or filename.is_symlink():
        return False
    model = shared_model(values, 'BRANCH')
    data = {field: int(model[key]) if key in ('CONTEXT_WINDOW', 'MAX_OUTPUT_TOKENS') and re.fullmatch(r'[0-9]+', model[key]) else model[key]
            for key, field in PI_BRANCH_MODEL_FIELDS.items()}
    data.update(PI_BRANCH_LIMIT_FIELDS)
    local(root, 'config').mkdir(exist_ok=True, mode=0o700)
    with filename.open('x', encoding='utf-8') as output:
        filename.chmod(0o600)
        output.write(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    return True


def pi_branch_model(data):
    return {key: str(data[field]) if data.get(field) not in (None, '') else MODEL_DEFAULTS[key]
            for key, field in PI_BRANCH_MODEL_FIELDS.items()}


def role_models(values, branch=None):
    """Main/router/iHub/A2A from .env; the Pi branch from config/pi-branch.json."""
    models = {role.lower(): shared_model(values, role) for role in MODEL_ROLES if role != 'BRANCH'}
    models['branch'] = pi_branch_model(branch) if branch is not None else shared_model(values, 'BRANCH')
    return {role.lower(): models[role.lower()] for role in MODEL_ROLES}


def validate(values, branch=None):
    if values.get('BERNARD_MAIN_HOST', 'broker') != 'broker':
        raise ValueError('原版 pi-connect 接入要求 BERNARD_MAIN_HOST=broker；旧分叉托管模式不再用于统一启动')
    if values.get('BERNARD_EXECUTION_MODE', 'auto') not in ('auto', 'direct', 'termux', 'docker', 'wsl', 'vm'):
        raise ValueError('BERNARD_EXECUTION_MODE 不支持')
    required = ['BERNARD_WEB_TOKEN']
    for key in required:
        if not values.get(key) or 'your-' in values[key]:
            raise ValueError(f'请在运行目录 config/.env 中配置 {key}')
    legacy = sorted(key for key in values if PI_BRANCH_LEGACY_ENV.fullmatch(key))
    if legacy:
        raise ValueError('Pi branch 配置已移到 config/pi-branch.json，请从 config/.env 删除：' + '、'.join(legacy))
    for role, model in role_models(values, branch).items():
        in_file = role == 'branch' and branch is not None
        # Name the field where the user actually edits it.
        name = (lambda key: 'config/pi-branch.json 的 ' + PI_BRANCH_MODEL_FIELDS[key]) if in_file else (lambda key: 'BERNARD_' + role.upper() + '_' + key)
        for key in ('BASE_URL', 'MODEL'):
            if not model[key] or 'your-' in model[key]:
                raise ValueError(f'请配置 {name(key)}' if in_file else f'请在运行目录 config/.env 中配置 {name(key)} 或公共 BERNARD_{key}')
        url = urlsplit(model['BASE_URL'])
        if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password:
            raise ValueError(name('BASE_URL') + ' 必须是无内嵌凭据的 HTTP(S) 地址')
        if model['API'] not in ('openai-responses', 'openai-completions'):
            raise ValueError(name('API') + ' 不支持')
        if model['THINKING'] not in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh'):
            raise ValueError(name('THINKING') + ' 不支持')
        window = positive(model, 'CONTEXT_WINDOW', 128000)
        if positive(model, 'MAX_OUTPUT_TOKENS', 16384) >= window:
            raise ValueError(name('MAX_OUTPUT_TOKENS') + ' 输出 token 上限必须小于上下文窗口')
    proxy = values.get('BERNARD_LLM_PROXY', '').strip()
    if proxy:
        try:
            address = urlsplit(proxy)
            if address.scheme not in ('http', 'https') or not address.hostname or address.path not in ('', '/') or address.query or address.fragment:
                raise ValueError()
            address.port
        except ValueError:
            raise ValueError('BERNARD_LLM_PROXY 必须为空或有效的 HTTP/HTTPS 代理地址') from None
    channel_configs(values)
    ports = [positive(values, key, default, 65535) for key, default in (
        ('BERNARD_WEB_PORT', 9820), ('BERNARD_BRIDGE_PORT', 9810))] + list(ui_ports(values).values())
    if len(set(ports)) != len(ports):
        raise ValueError('Web、bridge、Observer 与 Webchat 端口不能相同')
    positive(values, 'BERNARD_MAX_ACTIVE_BRANCHES', 3)
    routing_flags(values)
    main_context_ratios(values)
    if branch is not None:
        pi_branch_limits(branch)


INIT_TOKENS = ('BERNARD_WEB_TOKEN', 'BERNARD_OBSERVER_TOKEN', 'BERNARD_WEBCHAT_TOKEN')
UI_SERVICES = {'observer': ('BERNARD_OBSERVER_TOKEN', 'BERNARD_OBSERVER_PORT', 9830),
               'webchat': ('BERNARD_WEBCHAT_TOKEN', 'BERNARD_WEBCHAT_PORT', 9840)}


def ui_ports(values):
    """Observer/Webchat read their own token from config/.env; only the ports matter here."""
    ports = {}
    for name, (token_key, port_key, default) in UI_SERVICES.items():
        token = values.get(token_key, '')
        if token and not re.fullmatch(r'[\x21-\x7e]{24,256}', token):
            raise ValueError(token_key + ' 必须为 24 到 256 个非空白 ASCII 字符')
        ports[name] = positive(values, port_key, default, 65535)
    return ports


def routing_flags(values):
    flags = {name: values.get(name, '0').strip()
             for name in ('BERNARD_DYNAMIC_ROUTING', 'BERNARD_IHUB_ROOT_MANAGER')}
    for name, value in flags.items():
        if value not in ('0', '1'):
            raise ValueError(name + ' 必须为 0 或 1')
    if flags['BERNARD_IHUB_ROOT_MANAGER'] == '1' and flags['BERNARD_DYNAMIC_ROUTING'] != '1':
        raise ValueError('BERNARD_IHUB_ROOT_MANAGER 需要启用 BERNARD_DYNAMIC_ROUTING')
    return flags


def local(root, *parts):
    path = root.joinpath(*parts)
    if root != path.resolve() and root not in path.resolve().parents:
        raise ValueError('运行目录内的路径不能通过符号链接指向外部：' + str(path))
    return path


def native_profiles(root, create=False):
    """Keep native configuration roots instance-owned; never follow state links."""
    profiles = {name: root / '.bernard' / 'home' / directory
                for name, directory in (('codex', '.codex'), ('claude', '.claude'))}
    home = root / '.bernard/home'
    directories = [root / '.bernard', home, *profiles.values(), root / '.bernard/tmp',
                   home / '.config', home / '.cache', home / '.local', home / '.local/share', home / '.local/state']
    files = [(profiles['codex'] / name) for name in ('config.toml', 'auth.json')]
    if profiles['codex'].is_dir():
        files.extend(profiles['codex'].glob('*.config.toml'))
    files.extend(profiles['claude'] / name for name in ('settings.json', '.claude.json', '.credentials.json'))
    # Check every target before creating anything or opening a configuration.
    for filename, directory in [(item, True) for item in directories] + [(item, False) for item in files]:
        try:
            info = filename.lstat()
        except FileNotFoundError:
            continue
        valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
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
                    profiles['claude'] / 'settings.json': '{}\n'}
        for filename, content in defaults.items():
            try:
                with filename.open('x', encoding='utf-8') as output:
                    output.write(content)
                filename.chmod(0o600)
            except FileExistsError:
                pass
    return profiles


NATIVE_ENV_PREFIXES = ('CODEX_', 'CLAUDE_', 'ANTHROPIC_', 'OPENAI_', 'AWS_', 'AZURE_',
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
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('原生凭据配置必须是实例内独立普通文件：' + str(filename))
    return filename


def valid_native_env_key(name, executor):
    if executor == 'claude':
        return name == 'BERNARD_CLAUDE_EXECUTABLE'
    return (bool(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name))
            and name.upper() not in {'HOME', 'USERPROFILE', 'PATH', 'TMPDIR', 'TMP', 'TEMP',
                'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'CODEX_HOME',
                'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'}
            and not name.upper().startswith(('XDG_', 'BERNARD_', 'PI_', 'TADA_'))
            and name.upper() not in {key.upper() for key in NATIVE_PROXY_ENV})


def native_executor_values(root, executor):
    filename = native_profiles(root)[executor] / 'executor.env'
    try:
        info = filename.lstat()
    except FileNotFoundError:
        return {}
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
        raise ValueError('native_executor_env_must_be_private')
    values = read_env(filename)
    if any(not valid_native_env_key(name, executor) for name in values):
        raise ValueError('native_executor_env_invalid')
    return values


def native_codex_proxy(root):
    directory = local(root, 'config')
    filename = directory / 'native-executors.json'
    if not directory.exists() and not directory.is_symlink():
        return {}
    if directory.is_symlink() or not directory.is_dir() or directory.resolve() != directory:
        raise ValueError('native_executor_options_invalid: configuration directory must be private')
    if not filename.exists() and not filename.is_symlink():
        return {}
    info = filename.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 65536:
        raise ValueError('native_executor_options_invalid: configuration must be a private regular file')
    try:
        sections = json.loads(filename.read_text(encoding='utf-8'))
    except (ValueError, UnicodeError):
        raise ValueError('native_executor_options_invalid: configuration is not valid JSON') from None
    if not isinstance(sections, dict) or any(not isinstance(value, dict) for value in sections.values()):
        raise ValueError('native_executor_options_invalid: configuration must contain objects')
    if 'proxy' in sections.get('codex-cli', {}) and info.st_mode & 0o077:
        raise ValueError('native_executor_options_invalid: proxy configuration must be private')
    proxy = sections.get('codex-cli', {}).get('proxy', {})
    if not isinstance(proxy, dict) or any(name not in NATIVE_PROXY_ENV or not isinstance(value, str)
                                          or any(char in value for char in '\0\r\n')
                                          for name, value in proxy.items()):
        raise ValueError('native_executor_options_invalid: proxy must contain only standard proxy strings')
    return proxy


def native_environment(root, values, executor, source=SOURCE):
    if executor not in ('codex', 'claude'):
        raise ValueError('未知原生执行器：' + executor)
    native_env_file(root)
    env = environment(root, values, source)
    profiles = native_profiles(root)
    for name in list(env):
        upper = name.upper()
        if (upper in NATIVE_PROXY_ENV or upper.startswith((*NATIVE_ENV_PREFIXES, 'TADA_')) or upper in NATIVE_AUTH_ENV
                or upper in {'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BERNARD_LLM_PROXY'}
                or re.fullmatch(r'BERNARD_(?:(?:MAIN_|ROUTER_|IHUB_|BRANCH_|A2A_)?(?:MODEL|BASE_URL|API|THINKING|CONTEXT_WINDOW|MAX_OUTPUT_TOKENS)(?:_.*)?|API_KEY)', upper)):
            env.pop(name)
    home = root / '.bernard/home'
    env.update(CODEX_HOME=str(profiles['codex']), CLAUDE_CONFIG_DIR=str(profiles['claude']),
               XDG_CONFIG_HOME=str(home / '.config'), XDG_CACHE_HOME=str(home / '.cache'),
               XDG_DATA_HOME=str(home / '.local/share'), XDG_STATE_HOME=str(home / '.local/state'))
    for name in ('BERNARD_MAIN_HISTORY_TOKEN', 'BERNARD_MAIN_INGRESS_TOKEN', 'TADA_MAIN_MODEL', 'TADA_WORKER_MODEL',
                 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'):
        env.pop(name, None)
    # Native providers and MCP servers can name credential variables. Only an explicit
    # instance value is forwarded; an inherited host value never becomes fallback.
    dedicated = native_executor_values(root, executor)
    for kind in ('codex', 'claude'):
        for name in native_executor_values(root, kind):
            if name != 'BERNARD_CLAUDE_EXECUTABLE' or executor != 'claude':
                env.pop(name, None)
    for name in native_model_env_keys(root):
        env.pop(name, None)
        if executor == 'codex':
            if name in dedicated and name in values and dedicated[name] != values[name]:
                raise ValueError('native_executor_env_source_conflict:' + name)
            if name in dedicated or name in values:
                env[name] = dedicated.get(name, values.get(name))
    if executor == 'codex':
        env.update(native_codex_proxy(root))
    return env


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


def run_native(root, executor, arguments, source=SOURCE):
    native_profiles(root, create=True)
    values_file = native_env_file(root)
    values = read_env(values_file) if values_file.is_file() else {}
    env = native_environment(root, values, executor, source)
    local(root, '.bernard', 'tmp').mkdir(parents=True, exist_ok=True, mode=0o700)
    binary = env.get('BERNARD_CLAUDE_EXECUTABLE') if executor == 'claude' else shutil.which(executor, path=env.get('PATH'))
    if not binary:
        raise ValueError('找不到原版 ' + executor + '；请先安装该 CLI')
    command = arguments[1:] if arguments[:1] == ['--'] else arguments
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


def execution_policy(root, source=SOURCE):
    filename = local(root, 'config', 'execution-policy.json')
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
    return {'BERNARD_PI_BRANCH_HEAP_MB': str(heap), 'BERNARD_PI_IMAGE_BUDGET_JSON': json.dumps(selected, separators=(',', ':'))}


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


def environment(root, values, source=SOURCE, branch=None):
    state = local(root, '.bernard')
    home = local(root, '.bernard', 'home')
    profiles = native_profiles(root)
    env = {name: value for name, value in os.environ.items()
           if not name.startswith(NATIVE_ENV_PREFIXES) and name not in NATIVE_AUTH_ENV}
    mcp_file = local(root, 'config', 'mcp.json')
    shared_mcp_names = set()
    if mcp_file.is_file():
        shared_mcp_names = set(re.findall(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}', mcp_file.read_text(encoding='utf-8')))
        env.update({name: values[name] for name in shared_mcp_names if name in values})
    for flag, default in (('BERNARD_WEBCHAT_ACTIVITY', '1'), ('BERNARD_WEBCHAT_REPLY_PREVIEW', '1')):
        value = values.get(flag, default).strip()
        if value not in ('0', '1'):
            raise ValueError(flag + ' 必须为 0 或 1')
        env[flag] = value
    env.update(pi_branch_limits(branch or {}))
    env.update(routing_flags(values))
    env.update(main_context_ratios(values))
    env.pop('BERNARD_MAIN_CONFIG', None)
    selected_claude = claude_executable(native_executor_values(root, 'claude'), source=source)
    if selected_claude:
        env['BERNARD_CLAUDE_EXECUTABLE'] = selected_claude
    else:
        env.pop('BERNARD_CLAUDE_EXECUTABLE', None)
    env.pop('BERNARD_MAIN_INGRESS_TOKEN', None)
    for token, _, _ in UI_SERVICES.values():
        env.pop(token, None)  # UI access codes stay in config/.env, never in model processes.
    shared_memory = values.get('BERNARD_MEM_MEMORY_ROOT', '').strip() or os.environ.get('BERNARD_MEM_MEMORY_ROOT', '').strip() or str(local(root, 'Bernard'))
    if not Path(shared_memory).is_absolute():
        raise ValueError('BERNARD_MEM_MEMORY_ROOT 必须是绝对路径')
    env.update({
        'BERNARD_LLM_PROXY': values.get('BERNARD_LLM_PROXY', '').strip(),
        'HOME': str(home), 'USERPROFILE': str(home),
        'CODEX_HOME': str(home / '.codex'),
        'CLAUDE_CONFIG_DIR': str(profiles['claude']),
        'BERNARD_RUN_ROOT': str(root), 'BERNARD_SOURCE_ROOT': str(source),
        'BERNARD_ENV_FILE': str(local(root, 'config', '.env')), 'BERNARD_WORKSPACE': str(root),
        'BERNARD_AGENT_STATE': str(state / 'agent'),
        'BERNARD_GUARD_EXTENSION': str(source / 'core/extensions/pi-guard.ts'),
        'BERNARD_SUBAGENTS_ROOT': str(source / 'node_modules/@tintinweb/pi-subagents'),
        'BERNARD_TOOLKIT_ROOT': str(source / 'node_modules/pi-openai-toolkit'),
        'BERNARD_CODEX_ROOT': str(source / 'connect/codex/plugins/bernard-codex'),
        'BERNARD_CLAUDE_CODE_ROOT': str(source / 'connect/claude-code'),
        'BERNARD_PYTHON': sys.executable,
        'PI_CODING_AGENT_DIR': str(state / 'pi'),
        'PI_CODING_AGENT_SESSION_DIR': str(state / 'pi/sessions'),
        'PI_OFFLINE': '1', 'PI_TELEMETRY': '0', 'NO_COLOR': '1',
        'BERNARD_MEM_MEMORY_ROOT': shared_memory,
        'BERNARD_RULES_ROOT': str(home / 'Bernard-mem'),
        'BERNARD_CONNECT_SOCKET': str(state / 'connect/run/api.sock'),
        'BERNARD_PI_GUARD_LOG_DIR': str(state / 'logs/pi-guard'),
        'BERNARD_MAIN_ONLY': '1',
        'BERNARD_MAIN_HOST': values.get('BERNARD_MAIN_HOST', 'broker'),
        'BERNARD_MODEL_API_KEY': values.get('BERNARD_API_KEY', ''),
        'A2A_SERVER_ENABLED': 'false', 'PYTHONDONTWRITEBYTECODE': '1',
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
    for role, model in role_models(values, branch).items():
        env['BERNARD_' + role.upper() + '_MODEL_API_KEY'] = model['API_KEY']
    for name in native_model_env_keys(root) | set(native_executor_values(root, 'codex')):
        # Private credentials stay native; explicitly shared Pi MCP refs retain their source.
        if name not in shared_mcp_names or name not in values:
            env.pop(name, None)
    env['BERNARD_A2A_PROFILE'] = str(state / 'pi-a2a')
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
    for name in ('agents', 'mcp', 'execution-policy', 'native-executors'):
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
    for name in ('common/memory.md', 'common/delivery.md', 'main/role.md', 'main/tasks.md', 'main/reply.md', 'main/review.md'):
        filename = source / 'core/agent/prompts' / name
        if not filename.is_file() or not filename.read_text(encoding='utf-8').strip():
            raise ValueError('main 固定提示缺失或为空：' + name)


def check_capabilities(root, values, source=SOURCE):
    node = shutil.which('node')
    if not node:
        raise ValueError('检查角色能力配置需要 Node；请先安装运行依赖')
    result = subprocess.run([node, '--experimental-strip-types', str(source / 'core/agent/bin/check-capabilities.mjs'), str(root)],
                            env=environment(root, values, source), capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip()[-2000:] or '角色能力配置检查失败')


def check_native_executors(root, source=SOURCE):
    node = shutil.which('node')
    if not node:
        raise ValueError('需要 Node.js >=22.19')
    result = subprocess.run([node, '--experimental-strip-types', str(source / 'core/agent/bin/check-native-executors.mjs'), str(root)],
                            capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip()[-2000:] or '原生执行配置检查失败')


def prepare(root, values, source=SOURCE):
    existing = pi_branch_file(root)
    created = not (existing.exists() or existing.is_symlink())
    # Validate the file start would use before writing anything.
    validate(values, read_pi_branch(root) if not created else None)
    policy = execution_policy(root, source)
    check_native_executors(root, source)
    if created and ensure_pi_branch(root, values):
        print('已按主配置生成 Pi branch 配置：config/pi-branch.json', file=sys.stderr)
    branch = read_pi_branch(root)
    validate(values, branch)
    native_profiles(root)
    instance_documents(root, source, values.get('BERNARD_EXECUTION_MODE', 'auto'))
    env = environment(root, values, source, branch)
    env['BERNARD_MAIN_HISTORY_TOKEN'] = secrets.token_urlsafe(32)
    if env['BERNARD_MAIN_HOST'] == 'broker':
        env['BERNARD_MAIN_INGRESS_TOKEN'] = secrets.token_urlsafe(32)
    state = local(root, '.bernard')
    for name in ('home', 'config', 'logs', 'tmp', 'cache', 'pi/sessions', 'agent', 'connect'):
        local(root, '.bernard', name).mkdir(parents=True, exist_ok=True, mode=0o700)
    native_profiles(root, create=True)
    check_main_prompts(source)
    check_capabilities(root, values, source)
    template = source / 'core/bernard-mem-template'
    rules = local(root, '.bernard', 'home', 'Bernard-mem')
    if not rules.exists():
        shutil.copytree(template, rules)
    profile = state / 'pi'
    models = role_models(values, branch)
    providers = {role: 'bernard' if role == 'main' else 'bernard-' + role for role in models}
    selections = {role: providers[role] + '/' + model['MODEL'] for role, model in models.items()}
    packages = [str(source / 'core/agent')]
    packages.extend([str(source / 'node_modules/@tintinweb/pi-subagents'), {
        'source': str(source / 'node_modules/pi-openai-toolkit'),
        'extensions': ['src/responses-websocket/extension.ts'], 'skills': [], 'prompts': [], 'themes': [],
    }])
    settings_file = profile / 'settings.json'
    settings = json.loads(settings_file.read_text()) if settings_file.exists() else {}
    settings.update(defaultProvider='bernard', defaultModel=models['main']['MODEL'],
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
    model_config = {'providers': {providers[role]: {
        'baseUrl': model['BASE_URL'], 'apiKey': '$BERNARD_' + role.upper() + '_MODEL_API_KEY',
        'api': model['API'],
        'models': [{'id': model['MODEL'], 'name': model['MODEL'], 'reasoning': True,
                    'input': ['text', 'image'], 'contextWindow': positive(model, 'CONTEXT_WINDOW', 128000),
                    'maxTokens': positive(model, 'MAX_OUTPUT_TOKENS', 16384),
                    **({'compat': {'supportsDeveloperRole': False}}
                       if model['API'] == 'openai-responses' and urlsplit(model['BASE_URL']).hostname == 'api.deepseek.com' else {}),
                    'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0}}],
    } for role, model in models.items()}}
    save_json(profile / 'models.json', model_config)
    if not (profile / 'auth.json').exists():
        save_json(profile / 'auth.json', {})
    a2a_profile = local(root, '.bernard', 'pi-a2a')
    a2a_settings_file = a2a_profile / 'settings.json'
    a2a_settings = json.loads(a2a_settings_file.read_text()) if a2a_settings_file.exists() else {}
    a2a_settings.update({key: settings[key] for key in ('extensions', 'skills', 'retry', 'bernardModels', 'bernardModelThinking')})
    a2a_settings.update({'defaultProvider': providers['a2a'], 'defaultModel': models['a2a']['MODEL'],
                         'defaultThinkingLevel': models['a2a']['THINKING'],
                         'packages': [*packages, str(source / 'node_modules/@bacnh85/pi-a2a')]})
    save_json(a2a_settings_file, a2a_settings)
    save_json(a2a_profile / 'models.json', model_config)
    if not (a2a_profile / 'auth.json').exists():
        save_json(a2a_profile / 'auth.json', {})
    # Main-only policy is not copied into the independent A2A profile.
    if env['BERNARD_MAIN_HOST'] == 'broker':
        settings['extensions'].append(str(source / 'core/extensions/main-ingress.ts'))
        save_json(settings_file, settings)
    save_json(state / 'agent/branch-config.json', {'max_active_branches': positive(values, 'BERNARD_MAX_ACTIVE_BRANCHES', 3)})
    save_json(state / 'agent/execution-policy.json', policy)
    # A launch wrapper pins original Pi and preserves the caller-owned environment.
    pi_cli = source / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
    wrapper = local(root, '.bernard', 'config', 'pi-connect-adapter')
    node = shutil.which('node')
    if not node:
        raise ValueError('需要 Node.js >=22.19')
    entry = source / 'core/agent/bin/pi-connect-adapter.mjs' if env['BERNARD_MAIN_HOST'] == 'broker' else pi_cli
    wrapper.write_text('#!/bin/sh\nexec ' + shell_quote(node) + ' ' + shell_quote(str(entry)) + ' "$@"\n')
    wrapper.chmod(0o700)
    q = lambda value: json.dumps(str(value), ensure_ascii=False)
    channels = channel_configs(values, source)
    owner = channels[0]['route'] if channels else 'bernard:main'
    if env['BERNARD_MAIN_HOST'] == 'broker':
        routes = [{'channel': 'bridge:web:bernard', 'origin': 'bridge:web:bernard'},
                  {'channel': 'bridge:web-admin:bernard', 'origin': 'bridge:web:bernard'},
                  {'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'}]
        routes.extend({'channel': item['route'], 'origin': item['route']} for item in channels)
        main_config = state / 'config/main.json'
        # Operator-maintained identity bindings. Absence never grants history from routes.
        history_file = root / 'config/main-history.json'
        history = {}
        if history_file.exists() or history_file.is_symlink():
            if history_file.is_symlink() or not history_file.is_file() or history_file.stat().st_size > 65536:
                raise ValueError('config/main-history.json 必须是至多64KiB的普通文件')
            policy = json.loads(history_file.read_text())
            if not isinstance(policy, dict):
                raise ValueError('config/main-history.json 必须是显式主体授权对象')
            history = {'history': policy}  # Runtime validates exact sources and ambiguity before spawning main.
        save_json(main_config, {'cwd': str(root), 'project': 'bernard', 'routes': routes, 'previous_owner_route': owner,
                               'command': [node, str(pi_cli), '--mode', 'rpc', '--no-skills', '--model', selections['main'],
                                           '--thinking', models['main']['THINKING']],
                               'turn_helper': str(source / 'core/agent/runtime/turn-context.ts'),
                               'connect_socket': str(state / 'connect/run/api.sock'), **history})
        save_json(state / 'config/webchat.json', {
            'version': 1, 'root': str(root.resolve()), 'project': 'bernard', 'channel': 'webchat:bernard',
            'broker_socket': str((state / 'agent/broker.sock').resolve()),
            'ingress_token': env['BERNARD_MAIN_INGRESS_TOKEN'],
        })
        env['BERNARD_MAIN_CONFIG'] = str(main_config)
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
token = {q(values['BERNARD_WEB_TOKEN'])}
[[projects]]
name = "bernard"
reset_on_idle_mins = 0
reply_footer = false
show_context_indicator = false
{('disabled_commands = ["new", "switch", "delete", "fork", "dir", "cd", "model", "provider", "reasoning", "mode", "compress"]' if env['BERNARD_MAIN_HOST'] == 'broker' else '')}
[projects.agent]
type = "pi"
[projects.agent.options]
work_dir = {q(root)}
cmd = {q(wrapper)}
model = {q(selections['main'])}
'''
    for item in channels:
        config += platform_toml(item['type'], runtime_platform_options(item, root))
    if env['BERNARD_MAIN_HOST'] == 'broker':
        config += '\n[display]\nmode = "compact"\nthinking_messages = false\ntool_messages = false\n'
    file = local(root, '.bernard', 'config', 'connect.toml')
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
        print('正在构建 pi-connect、原版 Web 页面和 IM 配置工具。', flush=True)
        subprocess.run([tools['pnpm'], 'exec', 'tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', str(source / '.build/cache/pi-connect.tsbuildinfo')], cwd=tree / 'web', env=env, check=True)
        subprocess.run([tools['pnpm'], 'exec', 'vite', 'build'], cwd=tree / 'web', env=env, check=True)
        temporary = connect_binary(source).with_suffix('.new')
        subprocess.run([tools['go'], 'build', '-o', str(temporary), './cmd/pi-connect'], cwd=tree, env=env, check=True)
        helper = source / '.build/bin/im-config.new'
        with tempfile.TemporaryDirectory(prefix='im-config-', dir=source / '.build/tmp') as folder:
            folder = Path(folder)
            (folder / 'go.mod').write_text('module bernard-im-config\n\ngo 1.25.0\nrequire github.com/tasercake/pi-connect v0.0.0\nreplace github.com/tasercake/pi-connect => ' + json.dumps(str(tree)) + '\n')
            shutil.copy2(source / 'core/launcher/im-config.go', folder / 'main.go')
            subprocess.run([tools['go'], 'build', '-mod=mod', '-o', str(helper), '.'], cwd=folder, env=env, check=True)
        verify_connect(source)
        temporary.replace(connect_binary(source))
        helper.replace(source / '.build/bin/im-config')
        save_json(connect_binary(source).with_suffix('.origin.json'), {
            'commit': connect_pin(source)['commit'],
            'archive_sha256': connect_pin(source)['sha256'],
            'binary_sha256': hashlib.sha256(connect_binary(source).read_bytes()).hexdigest(),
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
    print('首次使用时，先加 --init 生成配置，填写 config/.env 中的模型设置，再加 --setup-im 接入 IM。')
    print('启动时加 --with-ui 可同时启动 Observer 和 Webchat。')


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


def supervise(root, values, env, config, *, with_ui=False, local_html_preview=False):
    state = root / '.bernard'
    if with_ui:
        missing = [token for token, _, _ in UI_SERVICES.values() if not values.get(token)]
        if missing:
            raise ValueError('--with-ui 需要在 config/.env 中配置 ' + '、'.join(missing) + '（start.sh --init 新建配置时会自动生成）')
    if not channel_configs(values):
        raise ValueError('原版 pi-connect 要求至少一个 IM 平台；请先执行 start.sh --setup-im')
    binary = Path(values.get('BERNARD_CONNECT_BINARY') or connect_binary())
    if not binary.is_absolute():
        binary = root / binary
    if not binary.is_file():
        raise ValueError('缺少 Connect 可执行文件；请先执行源码目录的 install.sh')
    if not values.get('BERNARD_CONNECT_BINARY'):
        marker = binary.with_suffix('.origin.json')
        origin = json.loads(marker.read_text()) if marker.is_file() else {}
        if origin.get('commit') != connect_pin()['commit'] or origin.get('binary_sha256') != hashlib.sha256(binary.read_bytes()).hexdigest():
            raise ValueError('pi-connect 构建来源不匹配；请重新执行源码目录的 install.sh')
    for sock in (state / 'agent/broker.sock',):
        if len(os.fsencode(sock)) > 100:
            raise ValueError('运行目录路径过长，无法创建 Unix socket；请选用更短的运行路径')
    children, logs = [], []
    stopping = False

    def stop(*_):
        nonlocal stopping
        stopping = True

    def spawn(name, command, process_env, *, show_address=False):
        output = (state / 'logs' / (name + '.log')).open('ab')
        logs.append(output)
        child = subprocess.Popen(command, cwd=root, env=process_env, stdin=subprocess.DEVNULL,
                                 stdout=None if show_address else output, stderr=output, start_new_session=True)
        children.append((name, child))
        return child

    def wait(check, name):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline and not stopping:
            if any(p.poll() is not None for _, p in children):
                raise RuntimeError('启动进程退出；请检查运行目录 .bernard/logs')
            try:
                if check():
                    return
            except (OSError, ValueError, http.client.HTTPException):
                pass
            time.sleep(.2)
        raise RuntimeError(name + ' 未就绪；请检查运行目录 .bernard/logs')

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        node = shutil.which('node')
        spawn('broker', [node, '--experimental-strip-types', str(SOURCE / 'core/agent/runtime/broker.ts')],
              {**env, 'BERNARD_ROLE': 'worker', 'BERNARD_MAIN_HISTORY_TOKEN': ''})
        wait(lambda: json_health(state / 'agent/broker.sock'), 'Broker')
        connect_env = {**env, 'BERNARD_ROLE': 'front'}
        if env['BERNARD_MAIN_HOST'] == 'broker':
            # Only reviewed broker deliveries call this channel socket. Native
            # main/branch outbound tool restrictions remain in their Pi hosts.
            connect_env.update(BERNARD_MAIN_HISTORY_TOKEN='')
        spawn('connect', [str(binary), '--config', str(config)], connect_env)

        def web_ready():
            host = values.get('BERNARD_WEB_HOST', '127.0.0.1')
            probe_host = '127.0.0.1' if host in ('0.0.0.0', '') else '::1' if host == '::' else host
            conn = http.client.HTTPConnection(probe_host, positive(values, 'BERNARD_WEB_PORT', 9820), timeout=1)
            try:
                endpoint = '/api/v1/status' if env['BERNARD_MAIN_HOST'] == 'broker' else '/api/v1/shared-main'
                conn.request('GET', endpoint, headers={'Authorization': 'Bearer ' + values['BERNARD_WEB_TOKEN']})
                response = conn.getresponse()
                result = json.loads(response.read())
                return response.status == 200 and (result.get('ok') is True if env['BERNARD_MAIN_HOST'] == 'broker' else result.get('data', {}).get('enabled') is True)
            finally:
                conn.close()

        wait(web_ready, 'Web/main')
        if with_ui:
            # Both CLIs read their own token and port from --root config/.env.
            # Pass no UI credentials through the broker/model environment.
            ui_env = {key: env[key] for key in ('PATH', 'LANG', 'LC_ALL', 'TERMUX_VERSION', 'PREFIX') if key in env}
            for name in UI_SERVICES:
                command = [node, str(SOURCE / f'connect/{name}/bin/{name}.mjs'), '--root', str(root)]
                if name == 'webchat' and local_html_preview:
                    command.append('--local-html-preview')
                spawn(name, command, ui_env, show_address=True)
        save_json(state / 'launcher.json', {'pid': os.getpid(), 'run_root': str(root), 'children': {n: p.pid for n, p in children}})
        print(f"Bernard 已启动：http://{values.get('BERNARD_WEB_HOST', '127.0.0.1')}:{positive(values, 'BERNARD_WEB_PORT', 9820)}", flush=True)
        print('Web 使用 config/.env 中的 BERNARD_WEB_TOKEN 登录；main 在首次消息时启动原生 Pi 会话。', flush=True)
        print('运行数据目录：' + str(root) + '；Ctrl+C 停止本实例。', flush=True)
        while not stopping:
            for name, child in children:
                if child.poll() is not None:
                    raise RuntimeError(f'{name} 已退出；请查看 .bernard/logs/{name}.log')
            time.sleep(.3)
    finally:
        for _, child in reversed(children):
            if child.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGTERM)
        for _, child in reversed(children):
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
                child.wait()
        for output in logs:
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
    print('请填写模型配置，并执行 start.sh --setup-im 引导接入至少一个 IM。新建 config/.env 已生成随机访问码：' + '、'.join(INIT_TOKENS) + '。')
    print('Pi branch 配置 config/pi-branch.json 在首次启动时按主模型配置生成，可单独修改。')
    print('先执行源码 install.sh 完成安装和构建；填写后执行 start.sh --check，再无参数启动。')


def main():
    parser = argparse.ArgumentParser(prog='start.sh', description=__doc__)
    parser.add_argument('--clean', action='store_true', help='with --install: clean source dependencies and build artifacts before reinstalling; preserve runtime data')
    parser.add_argument('--clean-only', action='store_true', help='only clean source dependencies and build artifacts; do not download, install or build')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--with-ui', action='store_true', help='正常启动 Bernard，并同时启动 Observer 和 Webchat')
    modes.add_argument('--init', action='store_true', help='create config/.env and instance identity/environment documents; preserve user configuration')
    modes.add_argument('--check', action='store_true', help='validate config/.env and pinned dependencies without writing state')
    modes.add_argument('--prepare', action='store_true', help='write module configurations without starting processes')
    modes.add_argument('--setup-im', nargs='?', const='menu', metavar='PLATFORM', help='configure an original Connect IM channel; QR where supported, then one-time owner/chat pairing')
    modes.add_argument('--native', choices=('codex', 'claude'), help='run an original CLI with this instance native configuration; pass CLI arguments after --')
    modes.add_argument('--install', action='store_true', help='install dependencies and build ready-to-run Connect/Web beside source; no runtime configuration required')
    modes.add_argument('--install-deps', action='store_true', help='install npm, Go and Web dependencies beside source; no runtime configuration required')
    parser.add_argument('--local-html-preview', action='store_true',
                        help='仅与 --with-ui 一起使用：为本次启动的本机 Webchat 开启自包含单页 HTML 预览（默认关闭）')
    parser.add_argument('native_args', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.local_html_preview and not args.with_ui:
        parser.error('--local-html-preview 需要 --with-ui；请执行 start.sh --with-ui --local-html-preview')
    if args.clean_only and (args.clean or args.init or args.check or args.prepare or args.install_deps or args.setup_im or args.native or args.with_ui):
        parser.error('--clean-only 不能与其他操作同时使用')
    if args.native_args and not args.native:
        parser.error('CLI 参数只能与 --native 同时使用')
    if args.clean and not args.install:
        parser.error('--clean 仅用于安装；请执行 install.sh --clean')
    os.umask(0o077)
    root = Path.cwd().resolve()
    if args.native:
        run_native(root, args.native, args.native_args)
        return
    if args.clean_only or args.install or args.install_deps:
        run_installation(clean=args.clean, clean_only=args.clean_only, dependencies_only=args.install_deps)
        return
    if args.init:
        initialize(root)
        return
    if args.check:
        if legacy_config_moves(root):
            raise ValueError('检测到旧位置配置；请停止实例后执行 start.sh --init 迁入 config/，再检查')
    else:
        migrate_config(root)
    filename = local(root, 'config', '.env')
    if not filename.is_file():
        raise ValueError('当前执行目录缺少 config/.env；请先执行 start.sh --init 生成模板后填写')
    values = read_env(filename)
    if args.setup_im:
        setup_im(root, values, args.setup_im)
        return
    # --check writes nothing: validate the existing Pi branch file, or the one
    # start/--prepare would generate from the shared model settings.
    existing = pi_branch_file(root)
    validate(values, read_pi_branch(root) if existing.exists() or existing.is_symlink() else None)
    execution_policy(root)
    require_dependencies()
    if args.check:
        check_main_prompts()
        check_capabilities(root, values)
        check_native_executors(root)
        print('配置与依赖检查通过；运行根目录：' + str(root))
        return
    local(root, '.bernard').mkdir(exist_ok=True, mode=0o700)
    with local(root, '.bernard', 'launcher.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('此运行目录已有 Bernard 实例') from None
        env, config = prepare(root, values)
        if args.prepare:
            print('模块配置已生成：' + str(config.parent))
        else:
            supervise(root, values, env, config, with_ui=args.with_ui, local_html_preview=args.local_html_preview)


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
