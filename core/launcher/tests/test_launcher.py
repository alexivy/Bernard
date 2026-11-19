import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

SOURCE = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('launcher', SOURCE / 'core/launcher/main.py')
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class LauncherTests(unittest.TestCase):
    def test_with_ui_passes_same_instance_root_without_credentials_or_regenerating_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / '.bernard/logs').mkdir(parents=True)
            (root / 'config').mkdir()
            binary = root / 'synthetic-connect'
            binary.touch()
            values = {**self.values(), 'BERNARD_CONNECT_BINARY': str(binary),
                      'BERNARD_OBSERVER_TOKEN': 'synthetic-observer-0000000000',
                      'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-0000000000'}
            (root / 'config/.env').write_text(''.join(f'{key}={value}\n' for key, value in values.items()))
            env = {'PATH': os.environ.get('PATH', ''), 'BERNARD_MAIN_HOST': 'broker',
                   'BERNARD_MAIN_INGRESS_TOKEN': 'synthetic-private-ingress', 'BERNARD_WEB_TOKEN': values['BERNARD_WEB_TOKEN']}
            config = root / 'synthetic.toml'
            started, handlers = [], {}

            class Child:
                pid = 987654
                def poll(self):
                    return None
                def wait(self, timeout):
                    return 0

            class Connection:
                def __init__(self, *args, **kwargs):
                    pass
                def request(self, *args, **kwargs):
                    pass
                def getresponse(self):
                    return self
                status = 200
                def read(self):
                    return b'{"ok":true}'
                def close(self):
                    pass

            def spawn(command, **kwargs):
                started.append((command, kwargs))
                return Child()

            def saved(path, value):
                handlers[launcher.signal.SIGTERM]()

            with patch.object(launcher, 'channel_configs', return_value=[{}]), \
                 patch.object(launcher, 'json_health', return_value=True), \
                 patch.object(launcher.http.client, 'HTTPConnection', Connection), \
                 patch.object(launcher.subprocess, 'Popen', side_effect=spawn), \
                 patch.object(launcher.signal, 'signal', side_effect=lambda kind, handler: handlers.update({kind: handler})), \
                 patch.object(launcher.os, 'killpg'), patch.object(launcher, 'save_json', side_effect=saved), \
                 patch.object(launcher.os, 'umask'), patch.object(launcher.Path, 'cwd', return_value=root), \
                 patch.object(launcher, 'require_dependencies'), patch.object(launcher, 'prepare', return_value=(env, config)), \
                 patch('builtins.print'):
                flag = '--local-html-preview'
                for args in ([], ['--with-ui'], ['--with-ui', flag]):
                    with self.subTest(args=args), patch('sys.argv', ['start.sh', *args]):
                        started.clear()
                        launcher.main()
                        self.assertEqual(len(started), 4 if args else 2)
                        self.assertEqual([options['cwd'] for _, options in started], [root] * len(started))
                        self.assertEqual([command[1] for command, _ in started if flag in command],
                                         [str(SOURCE / 'connect/webchat/bin/webchat.mjs')] if flag in args else [])
                        for (command, options), service in zip(started[2:], ('observer', 'webchat')):
                            expected = [str(SOURCE / f'connect/{service}/bin/{service}.mjs'), '--root', str(root)]
                            if service == 'webchat' and flag in args:
                                expected.append(flag)
                            self.assertEqual(command[1:], expected)
                            self.assertEqual(options['env'], {'PATH': env['PATH']})
            with self.assertRaisesRegex(ValueError, 'BERNARD_OBSERVER_TOKEN'):
                launcher.supervise(root, {'BERNARD_CONNECT_BINARY': str(binary), 'BERNARD_WEB_TOKEN': 'synthetic-pcon-secret'},
                                   {}, root / 'synthetic.toml', with_ui=True)

    def test_explicit_history_bindings_are_projected_without_inventing_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            launcher.prepare(root, self.values())
            generated = root / '.bernard/config/main.json'
            self.assertNotIn('history', json.loads(generated.read_text()))
            policy = {'version': 1, 'same_source': False, 'bindings': [{'subject': 'synthetic-owner', 'channels': ['webchat:bernard', 'bridge:web:bernard']}]}
            editable = root / 'config/main-history.json'
            editable.write_text(json.dumps(policy))
            launcher.prepare(root, self.values())
            self.assertEqual(json.loads(generated.read_text())['history'], policy)
            self.assertEqual(json.loads(editable.read_text()), policy)
            editable.unlink()
            editable.symlink_to(generated)
            with self.assertRaises(ValueError):
                launcher.prepare(root, self.values())

    def test_with_ui_is_only_a_startup_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run([str(SOURCE / 'start.sh'), '--help'], cwd=tmp, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('--with-ui', result.stdout)
            flag = '--local-html-preview'
            self.assertIn(flag, result.stdout)
            self.assertIn('仅与 --with-ui 一起使用', result.stdout)
            self.assertIn('默认关闭', result.stdout)
            for args in ([flag], ['--prepare', flag]):
                with self.subTest(args=args):
                    result = subprocess.run([str(SOURCE / 'start.sh'), *args], cwd=tmp, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn('start.sh --with-ui --local-html-preview', result.stderr)
                    self.assertEqual(list(Path(tmp).iterdir()), [])
            for other in ('--init', '--check', '--prepare', '--clean-only'):
                with self.subTest(other=other):
                    result = subprocess.run([str(SOURCE / 'start.sh'), '--with-ui', other], cwd=tmp, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_webchat_visibility_flags_are_explicit_and_preview_defaults_on(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {'BERNARD_WEBCHAT_REPLY_PREVIEW': '0'}):
                env = launcher.environment(root, {})
                self.assertEqual(env['BERNARD_WEBCHAT_REPLY_PREVIEW'], '1')
                self.assertEqual(env['BERNARD_WEBCHAT_ACTIVITY'], '1')
            env = launcher.environment(root, {'BERNARD_WEBCHAT_REPLY_PREVIEW': '0', 'BERNARD_WEBCHAT_ACTIVITY': '0'})
            self.assertEqual(env['BERNARD_WEBCHAT_REPLY_PREVIEW'], '0')
            self.assertEqual(env['BERNARD_WEBCHAT_ACTIVITY'], '0')
            with self.assertRaises(ValueError):
                launcher.environment(root, {'BERNARD_WEBCHAT_REPLY_PREVIEW': 'true'})

    def test_pi_branch_limits_are_explicit_bounded_and_do_not_inherit_host_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {'BERNARD_PI_BRANCH_HEAP_MB': '999', 'BERNARD_PI_IMAGE_BUDGET_JSON': '{"source":1}'}):
                env = launcher.environment(root, {})
                self.assertEqual(env['BERNARD_PI_BRANCH_HEAP_MB'], '192')
                self.assertEqual(env['BERNARD_PI_IMAGE_BUDGET_JSON'], '{}')
        selected = launcher.pi_branch_limits({'heap_mb': 128, 'image_budget': {'source': 1048576}})
        self.assertEqual(selected['BERNARD_PI_BRANCH_HEAP_MB'], '128')
        self.assertEqual(json.loads(selected['BERNARD_PI_IMAGE_BUDGET_JSON']), {'source': 1048576})
        for branch in ({'heap_mb': 1}, {'heap_mb': '128'}, {'image_budget': {'source': 999999999}}, {'image_budget': {'pixels': True}}, {'image_budget': {'unknown': 1}}):
            with self.subTest(branch=branch), self.assertRaises(ValueError):
                launcher.pi_branch_limits(branch)
        for legacy in ('BERNARD_BRANCH_MODEL', 'BERNARD_PI_BRANCH_HEAP_MB', 'BERNARD_PI_IMAGE_BUDGET_JSON'):
            with self.subTest(legacy=legacy), self.assertRaisesRegex(ValueError, 'pi-branch.json'):
                launcher.validate({**self.values(), legacy: '1'})

    def test_pi_branch_file_is_generated_once_from_shared_settings_and_then_owned(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {**self.values(), 'BERNARD_THINKING': 'medium', 'BERNARD_CONTEXT_WINDOW': '272000'}
            with patch('builtins.print'):
                env, _ = launcher.prepare(root, values)
            filename = root / 'config/pi-branch.json'
            self.assertEqual(filename.stat().st_mode & 0o777, 0o600)
            data = json.loads(filename.read_text())
            self.assertEqual(data, {'base_url': values['BERNARD_BASE_URL'], 'api_key': 'test-secret', 'model': 'test',
                                    'api': 'openai-responses', 'thinking': 'medium', 'context_window': 272000,
                                    'max_output_tokens': 16384, 'heap_mb': 192, 'image_budget': {}})
            self.assertEqual(env['BERNARD_BRANCH_MODEL_API_KEY'], 'test-secret')
            # The generated file is owned by the user afterwards; .env changes do not overwrite it.
            data.update(model='branch-only', api_key='branch-secret', heap_mb=256)
            filename.write_text(json.dumps(data))
            env, _ = launcher.prepare(root, {**values, 'BERNARD_MODEL': 'main-only'})
            models = json.loads((root / '.bernard/pi/models.json').read_text())['providers']
            self.assertEqual(models['bernard-branch']['models'][0]['id'], 'branch-only')
            self.assertEqual(models['bernard']['models'][0]['id'], 'main-only')
            self.assertEqual(env['BERNARD_BRANCH_MODEL_API_KEY'], 'branch-secret')
            self.assertEqual(env['BERNARD_PI_BRANCH_HEAP_MB'], '256')
            self.assertNotIn('branch-secret', json.dumps(models))
            filename.chmod(0o644)
            with self.assertRaisesRegex(ValueError, '0600'):
                launcher.prepare(root, values)
            filename.chmod(0o600)
            filename.write_text(json.dumps({**data, 'extra': 1}))
            with self.assertRaisesRegex(ValueError, '只允许字段'):
                launcher.prepare(root, values)

    def test_main_context_ratios_are_validated_and_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            env = launcher.environment(root, {})
            self.assertEqual((env['BERNARD_MAIN_COMPACT_RATIO'], env['BERNARD_MAIN_KEEP_RATIO'], env['BERNARD_MAIN_SUMMARY_RATIO'],
                              env['BERNARD_MAIN_AUTO_COMPACT']), ('0.48', '0.12', '0.037', 'true'))
            env = launcher.environment(root, {'BERNARD_MAIN_COMPACT_RATIO': '0.5', 'BERNARD_MAIN_AUTO_COMPACT': 'false'})
            self.assertEqual((env['BERNARD_MAIN_COMPACT_RATIO'], env['BERNARD_MAIN_AUTO_COMPACT']), ('0.5', 'false'))
        for values in ({'BERNARD_MAIN_COMPACT_RATIO': '1'}, {'BERNARD_MAIN_KEEP_RATIO': 'abc'},
                       {'BERNARD_MAIN_KEEP_RATIO': '0.6'}, {'BERNARD_MAIN_AUTO_COMPACT': 'no'}):
            with self.subTest(values=values), self.assertRaises(ValueError):
                launcher.main_context_ratios(values)

    def test_ui_tokens_and_ports_are_validated_and_kept_out_of_model_processes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {**self.values(), 'BERNARD_OBSERVER_TOKEN': 'synthetic-observer-0000000000',
                      'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-0000000000'}
            env = launcher.environment(root, values)
            self.assertNotIn('BERNARD_OBSERVER_TOKEN', env)
            self.assertNotIn('BERNARD_WEBCHAT_TOKEN', env)
            launcher.validate(values)
            for bad in ({'BERNARD_OBSERVER_TOKEN': 'short'}, {'BERNARD_WEBCHAT_PORT': '9820'}, {'BERNARD_OBSERVER_PORT': '99999'}):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    launcher.validate({**values, **bad})

    def test_main_prompts_are_required_and_nonempty(self):
        names = ('common/memory.md', 'common/delivery.md', 'main/role.md', 'main/tasks.md', 'main/reply.md', 'main/review.md')
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp)
            with self.assertRaisesRegex(ValueError, 'main 固定提示'):
                launcher.check_main_prompts(source)
            for name in names:
                filename = source / 'core/agent/prompts' / name
                filename.parent.mkdir(parents=True, exist_ok=True)
                filename.write_text('fixture rules')
            launcher.check_main_prompts(source)
            (source / 'core/agent/prompts/main/reply.md').write_text('   \n')
            with self.assertRaisesRegex(ValueError, 'main/reply.md'):
                launcher.check_main_prompts(source)

    def test_public_npm_lock_does_not_depend_on_private_registry(self):
        lock = json.loads((SOURCE / 'package-lock.json').read_text())
        for name, package in lock['packages'].items():
            resolved = package.get('resolved', '')
            if resolved.startswith(('http://', 'https://')):
                self.assertEqual(urlsplit(resolved).netloc, 'registry.npmjs.org', name)

    def values(self):
        return {'BERNARD_BASE_URL': 'http://127.0.0.1:12345/v1', 'BERNARD_MODEL': 'test',
                'BERNARD_WEB_TOKEN': 'synthetic-only', 'BERNARD_API_KEY': 'test-secret'}

    def pi_branch(self, root, **fields):
        (root / 'config').mkdir(exist_ok=True)
        filename = root / 'config/pi-branch.json'
        data = {'base_url': 'http://127.0.0.1:12345/v1', 'api_key': 'test-secret', 'model': 'test', 'api': 'openai-responses',
                'thinking': 'low', 'context_window': 128000, 'max_output_tokens': 16384, 'heap_mb': 192, 'image_budget': {}}
        data.update(fields)
        filename.write_text(json.dumps(data))
        filename.chmod(0o600)
        return filename

    def test_native_profiles_preserve_original_configuration_across_prepare(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.prepare(root, self.values())
            profiles = launcher.native_profiles(root)
            self.assertEqual((profiles['codex'] / 'config.toml').read_text(), 'cli_auth_credentials_store = "file"\n')
            self.assertEqual((profiles['claude'] / 'settings.json').read_text(), '{}\n')
            self.assertEqual((profiles['codex'] / 'config.toml').stat().st_mode & 0o777, 0o600)
            custom = {profiles['codex'] / 'config.toml': 'model = "native-only"\nmodel_provider = "native-provider"\n',
                      profiles['codex'] / 'auth.json': '{"synthetic-native-auth":"preserved"}\n',
                      profiles['claude'] / 'settings.json': '{"model":"native-claude"}\n',
                      profiles['claude'] / '.claude.json': '{"synthetic-native-state":"preserved"}\n'}
            for filename, content in custom.items():
                filename.write_text(content)
            for _ in range(2):
                self.pi_branch(root, model='different-pi-model')
                env, _ = launcher.prepare(root, self.values())
                self.assertEqual(env['CODEX_HOME'], str(profiles['codex']))
                self.assertEqual(env['CLAUDE_CONFIG_DIR'], str(profiles['claude']))
                for filename, content in custom.items():
                    self.assertEqual(filename.read_text(), content)

    def test_native_environment_ignores_host_credentials_paths_and_proxy_but_allows_instance_env_key(self):
        inherited = {'CODEX_HOME':'/global/codex', 'CLAUDE_CONFIG_DIR':'/global/claude',
                     'CLAUDE_SECURESTORAGE_CONFIG_DIR':'/global/credentials', 'OPENAI_API_KEY':'host-secret',
                     'ANTHROPIC_AUTH_TOKEN':'host-secret', 'ANTHROPIC_MODEL':'host-model',
                     'AWS_PROFILE':'host-profile', 'AWS_WEB_IDENTITY_TOKEN_FILE':'/global/aws-token',
                     'AZURE_CLIENT_SECRET':'host-secret', 'GCLOUD_ACCESS_TOKEN':'host-secret',
                     'CLOUD_ML_PROJECT_ID':'host-project', 'CLOUDSDK_CONFIG':'/global/cloud',
                     'DYLD_INSERT_LIBRARIES':'/global/inject.dylib', 'TADA_WORKER_MODEL':'host-model',
                     'GOOGLE_APPLICATION_CREDENTIALS':'/global/google.json',
                     'SYNTHETIC_NATIVE_KEY':'host-custom-secret', 'HTTPS_PROXY':'http://global.invalid',
                     'http_proxy':'http://global.invalid', 'PATH':os.environ['PATH']}
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, inherited, clear=True):
            root = Path(tmp).resolve()
            profiles = launcher.native_profiles(root, create=True)
            (profiles['codex'] / 'config.toml').write_text('[model_providers.native]\nenv_key="SYNTHETIC_NATIVE_KEY"\n')
            values = {**self.values(), 'SYNTHETIC_NATIVE_KEY':'instance-only-secret'}
            env = launcher.native_environment(root, values, 'codex')
            for name in inherited.keys() - {'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SYNTHETIC_NATIVE_KEY'}:
                self.assertNotIn(name, env)
            self.assertEqual(env['SYNTHETIC_NATIVE_KEY'], 'instance-only-secret')
            self.assertEqual(env['CODEX_HOME'], str(profiles['codex']))
            self.assertEqual(env['HOME'], str(root / '.bernard/home'))
            self.assertEqual(env['XDG_CACHE_HOME'], str(root / '.bernard/home/.cache'))
            self.assertNotIn('BERNARD_BRANCH_MODEL_API_KEY', env)
            self.assertNotIn('SYNTHETIC_NATIVE_KEY', launcher.native_environment(root, {}, 'codex'))
            self.assertNotIn('SYNTHETIC_NATIVE_KEY', launcher.native_environment(root, values, 'claude'))
            # IM/MCP transport keeps its existing proxy policy.
            self.assertEqual(launcher.environment(root, values)['HTTPS_PROXY'], inherited['HTTPS_PROXY'])

    def test_native_env_key_cannot_change_instance_paths_or_process_controls(self):
        for name in ('HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PATH', 'TMP', 'TEMP', 'NODE_OPTIONS', 'LD_PRELOAD',
                     'DYLD_INSERT_LIBRARIES', 'HTTPS_PROXY', 'https_proxy'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                profile = launcher.native_profiles(root, create=True)['codex']
                (profile / 'config.toml').write_text('[model_providers.native]\nenv_key="' + name + '"\n')
                with self.assertRaisesRegex(ValueError, '进程控制变量'):
                    launcher.native_environment(root, {name:'/global'}, 'codex')

    def test_native_environment_resolves_native_toml_header_and_profile_references_and_explicit_proxy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profile = launcher.native_profiles(root, create=True)['codex']
            (profile / 'config.toml').write_text('[model_providers.native]\nenv_http_headers = { Authorization = "native_header" }\n'
                                                '[profiles.work.model_providers.native]\nenv_key = "NATIVE_PROFILE_KEY"\n')
            (profile / 'work.config.toml').write_text('[model_providers.native.env_http_headers]\n"X-Api-Key" = "PROFILE_HEADER"\n')
            (root / 'config').mkdir()
            filename = root / 'config/.env'
            filename.write_text('native_header=instance-header\nNATIVE_PROFILE_KEY=instance-key\nPROFILE_HEADER=instance-profile-header\nhttps_proxy=http://instance.invalid:1\n')
            values = launcher.read_env(filename)
            (root / 'config/native-executors.json').write_text(json.dumps({'codex-cli': {'proxy': {'https_proxy': 'http://codex.invalid:1'}}}))
            (root / 'config/native-executors.json').chmod(0o600)
            with patch.dict(os.environ, {'native_header':'host-header', 'NATIVE_PROFILE_KEY':'host-key',
                                         'PROFILE_HEADER':'host-profile-header', 'https_proxy':'http://host.invalid:1'}):
                env = launcher.native_environment(root, values, 'codex')
                for name in ('native_header', 'NATIVE_PROFILE_KEY', 'PROFILE_HEADER'):
                    self.assertEqual(env[name], values[name])
                self.assertEqual(env['https_proxy'], 'http://codex.invalid:1')
                clean = launcher.native_environment(root, {}, 'codex')
                for name in ('native_header', 'NATIVE_PROFILE_KEY', 'PROFILE_HEADER'):
                    self.assertNotIn(name, clean)
                self.assertEqual(clean['https_proxy'], 'http://codex.invalid:1')
                claude = launcher.native_environment(root, values, 'claude')
                self.assertNotIn('native_header', claude)
                self.assertNotIn('https_proxy', claude)

    def test_native_mcp_environment_references_use_only_instance_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profile = launcher.native_profiles(root, create=True)['codex']
            (profile / 'config.toml').write_text('[mcp_servers.local]\ncommand="synthetic-server"\nenv_vars=["MCP_LOCAL_KEY"]\n'
                                                '[mcp_servers.remote]\nurl="https://synthetic.invalid/mcp"\nbearer_token_env_var="MCP_REMOTE_TOKEN"\n')
            values = {'MCP_LOCAL_KEY':'instance-local', 'MCP_REMOTE_TOKEN':'instance-remote'}
            with patch.dict(os.environ, {'MCP_LOCAL_KEY':'host-local', 'MCP_REMOTE_TOKEN':'host-remote'}):
                env = launcher.native_environment(root, values, 'codex')
                clean = launcher.native_environment(root, {}, 'codex')
                claude = launcher.native_environment(root, values, 'claude')
                for name, value in values.items():
                    self.assertEqual(env[name], value)
                    self.assertNotIn(name, clean)
                    self.assertNotIn(name, claude)
            (profile / 'config.toml').write_text('[mcp_servers.local]\ncommand="synthetic-server"\nenv_vars=["HOME"]\n')
            with self.assertRaisesRegex(ValueError, '进程控制变量'):
                launcher.native_environment(root, {'HOME':'/global'}, 'codex')

    def test_native_profiles_reject_linked_state_before_writing(self):
        for relative, kind in [('.bernard', 'directory'), ('.bernard/home/.codex', 'directory'),
                               ('.bernard/home/.claude/settings.json', 'symlink'),
                               ('.bernard/home/.codex/auth.json', 'hardlink')]:
            with self.subTest(target=relative), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve() / 'instance'
                root.mkdir()
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                external = Path(tmp).resolve() / 'host-state'
                if kind == 'directory':
                    external.mkdir()
                    target.symlink_to(external, target_is_directory=True)
                else:
                    external.write_text('host sentinel')
                    if kind == 'hardlink':
                        os.link(external, target)
                    else:
                        target.symlink_to(external)
                before = external.stat()
                with self.assertRaisesRegex(ValueError, '不能使用链接'):
                    launcher.native_profiles(root, create=True)
                self.assertEqual(external.stat(), before)
                if external.is_file():
                    self.assertEqual(external.read_text(), 'host sentinel')

    def test_native_profiles_reject_linked_or_file_xdg_and_temporary_directories(self):
        for relative in ('.bernard/home/.config', '.bernard/home/.cache', '.bernard/home/.local',
                         '.bernard/home/.local/share', '.bernard/home/.local/state', '.bernard/tmp'):
            for kind in ('symlink', 'file'):
                with self.subTest(target=relative, kind=kind), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp).resolve() / 'instance'
                    root.mkdir()
                    target = root / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if kind == 'symlink':
                        external = Path(tmp).resolve() / 'outside'
                        external.mkdir()
                        target.symlink_to(external, target_is_directory=True)
                    else:
                        target.write_text('not a directory')
                    with self.assertRaisesRegex(ValueError, '不能使用链接'):
                        launcher.native_profiles(root, create=True)

    def test_native_claude_settings_cannot_redirect_its_private_environment(self):
        names = ('HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
                 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR', 'TMP', 'TEMP')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            profiles = launcher.native_profiles(root, create=True)
            filename = profiles['claude'] / 'settings.json'
            for name in names:
                with self.subTest(name=name):
                    original = json.dumps({'env':{name:'/outside'}})
                    filename.write_text(original)
                    with self.assertRaisesRegex(ValueError, '不能更改实例目录'):
                        launcher.native_profiles(root)
                    self.assertEqual(filename.read_text(), original)
            filename.write_text(json.dumps({'model':'user-native-model', 'env':{'ANTHROPIC_AUTH_TOKEN':'synthetic-instance-secret',
                                                                              'HOME':str(root / '.bernard/home')}}))
            launcher.native_profiles(root)

    def test_native_cli_rejects_linked_instance_credentials_before_reading(self):
        for kind in ('symlink', 'hardlink'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve() / 'instance'
                (root / 'config').mkdir(parents=True)
                outside = Path(tmp).resolve() / 'host.env'
                outside.write_text('OPENAI_API_KEY=synthetic-host-secret\n')
                filename = root / 'config/.env'
                if kind == 'symlink':
                    filename.symlink_to(outside)
                else:
                    os.link(outside, filename)
                with patch.object(launcher, 'read_env', side_effect=AssertionError('must not read global credentials')):
                    with self.assertRaises(ValueError):
                        launcher.run_native(root, 'codex', ['--version'])
                self.assertEqual(outside.read_text(), 'OPENAI_API_KEY=synthetic-host-secret\n')

    def test_native_cli_runs_without_bernard_config_or_dependencies_and_isolates_instances(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            host_home = base / 'host'
            host_home.mkdir()
            (host_home / '.codex').mkdir()
            sentinel = host_home / '.codex/config.toml'
            sentinel.write_text('host sentinel')
            bins = base / 'bin'
            bins.mkdir()
            script = '#!/usr/bin/env python3\nimport json,os,sys\nfrom pathlib import Path\nPath("native-probe.json").write_text(json.dumps({"args":sys.argv[1:],"home":os.environ["HOME"],"codex":os.environ["CODEX_HOME"],"claude":os.environ["CLAUDE_CONFIG_DIR"],"host_key":os.environ.get("OPENAI_API_KEY")}))\n'
            for name in ('codex', 'claude'):
                binary = bins / name
                binary.write_text(script)
                binary.chmod(0o700)
            for executor in ('codex', 'claude'):
                root = base / executor
                root.mkdir()
                if executor == 'claude':
                    profile = launcher.native_profiles(root, create=True)['claude']
                    (profile / 'executor.env').write_text('BERNARD_CLAUDE_EXECUTABLE=' + json.dumps(str(bins / 'claude')) + '\n')
                    (profile / 'executor.env').chmod(0o600)
                env = {**os.environ, 'HOME':str(host_home), 'CODEX_HOME':str(host_home / '.codex'),
                       'OPENAI_API_KEY':'host-secret', 'PATH':str(bins) + os.pathsep + os.environ['PATH']}
                result = subprocess.run([str(SOURCE / 'start.sh'), '--native', executor, '--', 'auth', 'status'],
                                        cwd=root, env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                probe = json.loads((root / 'native-probe.json').read_text())
                expected = ['-c', 'cli_auth_credentials_store="file"'] if executor == 'codex' else []
                self.assertEqual(probe['args'], [*expected, 'auth', 'status'])
                self.assertEqual(probe['home'], str(root / '.bernard/home'))
                self.assertEqual(probe['codex'], str(root / '.bernard/home/.codex'))
                self.assertEqual(probe['claude'], str(root / '.bernard/home/.claude'))
                self.assertIsNone(probe['host_key'])
                self.assertFalse((root / 'config').exists())
                self.assertFalse((root / '.bernard/pi').exists())
            self.assertEqual(sentinel.read_text(), 'host sentinel')

    def test_native_codex_cli_cannot_override_instance_credential_storage(self):
        overrides = [
            ['-c', 'cli_auth_credentials_store="ephemeral"', 'login', 'status'],
            ['login', '--config', 'cli_auth_credentials_store = "keyring"'],
            ['--config=cli_auth_credentials_store="auto"', 'login', 'status'],
            ['-c=cli_auth_credentials_store="ephemeral"', 'login', 'status'],
            ["-c'cli_auth_credentials_store'='ephemeral'", 'login', 'status'],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.object(launcher.shutil, 'which', return_value='/synthetic/codex'), patch.object(launcher.subprocess, 'run') as run:
                for arguments in overrides:
                    with self.subTest(arguments=arguments), self.assertRaisesRegex(ValueError, 'cli_auth_credentials_store'):
                        launcher.run_native(root, 'codex', arguments)
                run.assert_not_called()
                # After -- the same text is a native prompt, not a CLI override.
                run.return_value.returncode = 0
                launcher.run_native(root, 'codex', ['exec', '--', '-ccli_auth_credentials_store="ephemeral"'])
                self.assertEqual(run.call_args.args[0][-1], '-ccli_auth_credentials_store="ephemeral"')

    def test_execution_policy_defaults_are_created_only_when_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            example = SOURCE / 'core/config/execution-policy.example.json'
            expected = json.loads(example.read_text())
            self.assertEqual(launcher.execution_policy(root), expected)
            self.assertFalse((root / 'config').exists())
            launcher.instance_documents(root)
            editable = root / 'config/execution-policy.json'
            self.assertEqual(editable.read_bytes(), example.read_bytes())
            self.assertEqual(editable.stat().st_mode & 0o777, 0o600)
            launcher.prepare(root, self.values())
            self.assertEqual(json.loads((root / '.bernard/agent/execution-policy.json').read_text()), expected)

    def test_native_executor_defaults_preserve_explicit_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root)
            filename = root / 'config/native-executors.json'
            self.assertEqual(json.loads(filename.read_text()), {'codex-cli': {'proxy': {}}, 'claude-code': {}})
            configured = '{"codex-cli":{"collaborationMode":"plan","approvalPolicy":"never"},"claude-code":{"permissionMode":"plan"}}\n'
            filename.write_text(configured)
            launcher.instance_documents(root)
            launcher.check_native_executors(root)
            self.assertEqual(filename.read_text(), configured)
            self.assertEqual(filename.stat().st_mode & 0o777, 0o600)

    def test_invalid_native_executor_configuration_has_no_prepare_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            filename = root / 'config/native-executors.json'
            filename.write_text('{"codex-cli":{"approvalPolicy":"synthetic-invalid"}}')
            with self.assertRaisesRegex(ValueError, 'native_options'):
                launcher.prepare(root, self.values())
            self.assertEqual({entry.name for entry in root.iterdir()}, {'config'})
            self.assertEqual({entry.name for entry in (root / 'config').iterdir()}, {'native-executors.json'})

    def test_claude_executable_is_shared_and_explicit_selection_does_not_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root = base / 'instance'
            root.mkdir()
            binary = base / 'original-claude'
            binary.write_text('#!/bin/sh\nexit 0\n')
            binary.chmod(0o700)
            selected = {'BERNARD_CLAUDE_EXECUTABLE': str(binary)}
            self.assertEqual(launcher.claude_executable(selected), str(binary))
            launcher.native_profiles(root, create=True)
            private = root / '.bernard/home/.claude/executor.env'
            private.write_text('BERNARD_CLAUDE_EXECUTABLE=' + json.dumps(str(binary)) + '\n')
            private.chmod(0o600)
            env = launcher.native_environment(root, selected, 'claude')
            self.assertEqual(env['BERNARD_CLAUDE_EXECUTABLE'], str(binary))
            # CLI selection intentionally stopped consuming the old shared value.
            self.assertEqual(launcher.native_environment(root, {'BERNARD_CLAUDE_EXECUTABLE':'/synthetic/obsolete'}, 'claude')['BERNARD_CLAUDE_EXECUTABLE'], str(binary))
            for invalid in ['relative/claude', str(base / 'missing')]:
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'BERNARD_CLAUDE_EXECUTABLE'):
                    launcher.claude_executable({'BERNARD_CLAUDE_EXECUTABLE': invalid})

    def test_native_claude_prefers_installed_sdk_platform_binary_before_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp)
            sdk = source / 'node_modules/@anthropic-ai/claude-agent-sdk'
            package = source / 'node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64'
            sdk.mkdir(parents=True)
            package.mkdir(parents=True)
            (sdk / 'package.json').write_text(json.dumps({'optionalDependencies': {'@anthropic-ai/claude-agent-sdk-darwin-arm64': 'synthetic-version'}}))
            (package / 'package.json').write_text(json.dumps({'version': 'synthetic-version', 'os': ['darwin'], 'cpu': ['arm64']}))
            binary = package / 'claude'
            binary.write_text('#!/bin/sh\nexit 0\n')
            binary.chmod(0o700)
            with patch.object(launcher.platform, 'system', return_value='Darwin'), patch.object(launcher.platform, 'machine', return_value='arm64'), patch.object(launcher.shutil, 'which', return_value='/synthetic/older-claude'):
                self.assertEqual(launcher.claude_executable({}, {'PATH': '/synthetic/older-cli'}, source), str(binary.resolve()))

    def test_execution_policy_preserves_codex_selection_across_prepare(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root)
            editable = root / 'config/execution-policy.json'
            expected = {'default_executor': 'codex-cli', 'allowed_branch_executors': ['pi-subagents-sdk', 'codex-cli']}
            custom = json.dumps(expected, indent=4) + '\n'
            editable.write_text(custom)
            for _ in range(2):
                launcher.prepare(root, self.values())
                self.assertEqual(editable.read_text(), custom)
                self.assertEqual(json.loads((root / '.bernard/agent/execution-policy.json').read_text()), expected)
            future = {'default_executor': 'future-engine', 'allowed_branch_executors': ['future-engine']}
            editable.write_text(json.dumps(future))
            self.assertEqual(launcher.execution_policy(root), future)

    def test_invalid_execution_policies_are_rejected_before_prepare_writes(self):
        base = {'default_executor': 'pi-subagents-sdk', 'allowed_branch_executors': ['pi-subagents-sdk']}
        invalid = [None, [], {}, {'default_executor': 'pi-subagents-sdk'},
                   {**base, 'extra': True}, {**base, 'default_executor': None},
                   {**base, 'default_executor': ''}, {**base, 'default_executor': '   '},
                   {**base, 'default_executor': 'codex-cli'}, {**base, 'allowed_branch_executors': None},
                   {**base, 'allowed_branch_executors': []}, {**base, 'allowed_branch_executors': 'pi-subagents-sdk'},
                   {**base, 'allowed_branch_executors': ['pi-subagents-sdk', 'pi-subagents-sdk']},
                   {**base, 'allowed_branch_executors': ['pi-subagents-sdk', ' ']},
                   {**base, 'allowed_branch_executors': ['pi-subagents-sdk', 1]},
                   {**base, 'allowed_branch_executors': [['pi-subagents-sdk']]}]
        for raw in ['{'] + [json.dumps(value) for value in invalid]:
            with self.subTest(policy=raw), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                (root / 'config').mkdir()
                editable = root / 'config/execution-policy.json'
                editable.write_text(raw)
                with self.assertRaisesRegex(ValueError, 'execution-policy.json'):
                    launcher.prepare(root, self.values())
                self.assertEqual(editable.read_text(), raw)
                self.assertEqual({entry.name for entry in root.iterdir()}, {'config'})
                self.assertEqual({entry.name for entry in (root / 'config').iterdir()}, {'execution-policy.json'})

    def test_execution_policy_check_reads_configuration_without_writing(self):
        valid = {'default_executor': 'codex-cli', 'allowed_branch_executors': ['pi-subagents-sdk', 'codex-cli']}
        for policy in [None, valid, {**valid, 'allowed_branch_executors': []}]:
            with self.subTest(policy=policy), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                (root / 'config').mkdir()
                (root / 'config/.env').write_text('\n'.join(key + '=' + value for key, value in self.values().items()))
                if policy is not None:
                    (root / 'config/execution-policy.json').write_text(json.dumps(policy))
                before = {item.relative_to(root): item.read_bytes() for item in root.rglob('*') if item.is_file()}
                invalid = policy is not None and not policy['allowed_branch_executors']
                for mode in ['--check', '--prepare'] if invalid else ['--check']:
                    result = subprocess.run([str(SOURCE / 'start.sh'), mode], cwd=root, capture_output=True, text=True)
                    if invalid:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn('execution-policy.json', result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual({item.relative_to(root): item.read_bytes() for item in root.rglob('*') if item.is_file()}, before)
                    self.assertEqual({item.name for item in root.iterdir()}, {'config'})

    def test_loop_guard_is_pinned_once_and_host_configuration_does_not_override_roles(self):
        expected = {'LOOP_GUARD_ENABLED':'true', 'LOOP_GUARD_WARN_THRESHOLD':'3',
                    'LOOP_GUARD_BLOCK_THRESHOLD':'5', 'LOOP_GUARD_ABORT_THRESHOLD':'3',
                    'LOOP_GUARD_IGNORE_TOOLS':'', 'LOOP_GUARD_IGNORE_ERRORS':'false',
                    'LOOP_GUARD_USE_TERMINATE':'false'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {'LOOP_GUARD_ENABLED':'false', 'LOOP_GUARD_IGNORE_TOOLS':'read'}):
                env, _ = launcher.prepare(root, self.values())
            self.assertEqual({key:env[key] for key in expected}, expected)
            self.assertEqual(launcher.PLUGIN_VERSIONS['pi-death-loop-guard'], '0.1.2')
            entry = str(SOURCE / 'core/extensions/loop-guard.ts')
            for profile in ['pi', 'pi-a2a']:
                settings = json.loads((root / '.bernard' / profile / 'settings.json').read_text())
                self.assertEqual(settings['extensions'].count(entry), 1)

    def test_model_proxy_validates_and_only_passes_dedicated_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {'BERNARD_LLM_PROXY': 'http://inherited.invalid:1'}):
                self.assertEqual(launcher.environment(root, self.values())['BERNARD_LLM_PROXY'], '')
            values = {**self.values(), 'BERNARD_LLM_PROXY':'http://127.0.0.1:7897'}
            launcher.validate(values)
            env = launcher.environment(root, values)
            self.assertEqual(env['BERNARD_LLM_PROXY'], values['BERNARD_LLM_PROXY'])
            for value in ['socks5://localhost:7897', 'http://localhost/path', 'http://localhost:bad']:
                with self.assertRaisesRegex(ValueError, 'BERNARD_LLM_PROXY'):
                    launcher.validate({**values,'BERNARD_LLM_PROXY':value})

    def test_env_values_are_data_and_duplicates_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / '.env'
            f.write_text("BERNARD_MODEL='$(touch forbidden)'\nBERNARD_API_KEY=abc#def # note\n")
            self.assertEqual(launcher.read_env(f), {'BERNARD_MODEL': '$(touch forbidden)', 'BERNARD_API_KEY': 'abc#def'})
            f.write_text('BERNARD_MODEL=a\nBERNARD_MODEL=b\n')
            with self.assertRaises(ValueError):
                launcher.read_env(f)

    def test_prepare_removes_core_registration_without_touching_old_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            old = root / '.bernard/core'
            old.mkdir(parents=True)
            record = old / 'existing-record'
            record.write_text('preserved user state')
            profile = root / '.bernard/pi'
            profile.mkdir(parents=True)
            (profile / 'settings.json').write_text(json.dumps({'packages':[str(SOURCE / 'core/runtime')]}))
            launcher.prepare(root, self.values())
            self.assertEqual(record.read_text(), 'preserved user state')
            self.assertNotIn(str(SOURCE / 'core/runtime'), json.loads((profile / 'settings.json').read_text())['packages'])
            self.assertFalse((old / 'config.json').exists())

    def test_prepare_uses_caller_root_and_keeps_key_out_of_generated_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            persisted_env = 'SYNTHETIC_PERSISTENT_VALUE=unchanged\n'
            (root / 'config/.env').write_text(persisted_env)
            env, config = launcher.prepare(root, self.values())
            self.assertTrue(str(config).startswith(str(root)))
            for name in ('HOME', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'BERNARD_AGENT_STATE',
                         'BERNARD_MEM_MEMORY_ROOT', 'TMPDIR', 'XDG_CACHE_HOME'):
                self.assertTrue(Path(env[name]).is_relative_to(root), name)
            self.assertEqual(env['BERNARD_MEM_MEMORY_ROOT'], str(root / 'Bernard'))
            self.assertEqual(env['BERNARD_RULES_ROOT'], str(root / '.bernard/home/Bernard-mem'))
            self.assertFalse((root / '.bernard/core').exists())
            self.assertFalse(any(name.startswith('PHONEPI_') for name in env))
            for profile in ('pi', 'pi-a2a'):
                settings = json.loads((root / '.bernard' / profile / 'settings.json').read_text())
                self.assertNotIn(str(SOURCE / 'core/runtime'), settings['packages'])
            self.assertEqual(env['BERNARD_MODEL_API_KEY'], 'test-secret')
            self.assertGreater(len(env['BERNARD_MAIN_HISTORY_TOKEN']), 24)
            for f in (root / '.bernard/config').iterdir():
                self.assertNotIn('test-secret', f.read_text())
                self.assertNotIn(env['BERNARD_MAIN_HISTORY_TOKEN'], f.read_text())
            settings = json.loads((root / '.bernard/pi/settings.json').read_text())
            self.assertIn(str(SOURCE / 'core/agent'), settings['packages'])
            self.assertIn(str(SOURCE / 'core/extensions/instance-context.ts'), settings['extensions'])
            self.assertIn(str(SOURCE / 'core/extensions/outbound-policy.ts'), settings['extensions'])
            self.assertIn('tool_messages = false', config.read_text())
            self.assertNotIn('bernard_shared_main', config.read_text())
            self.assertNotIn(str(SOURCE / 'connect/bridge'), str(settings))
            self.assertIn('core/agent/bin/pi-connect-adapter.mjs', (root / '.bernard/config/pi-connect-adapter').read_text())
            self.assertNotIn(env['BERNARD_MAIN_INGRESS_TOKEN'], (root / '.bernard/config/main.json').read_text())
            webchat_file = root / '.bernard/config/webchat.json'
            self.assertEqual(webchat_file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(webchat_file.read_text()), {
                'version': 1, 'root': str(root), 'project': 'bernard', 'channel': 'webchat:bernard',
                'broker_socket': str(root / '.bernard/agent/broker.sock'),
                'ingress_token': env['BERNARD_MAIN_INGRESS_TOKEN'],
            })
            self.assertEqual((root / 'config/.env').read_text(), persisted_env)
            main = json.loads((root / '.bernard/config/main.json').read_text())
            self.assertEqual(main['routes'][0]['origin'], 'bridge:web:bernard')
            self.assertIn({'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'}, main['routes'])
            self.assertEqual(main['command'][-2:], ['--thinking', launcher.role_models(self.values())['main']['THINKING']])
            self.assertNotIn('core/extensions/main-ingress.ts', str(json.loads((root / '.bernard/pi-a2a/settings.json').read_text())['extensions']))
            self.assertNotIn('test-secret', (root / '.bernard/pi/models.json').read_text())
            self.assertFalse((root / '.bernard/build').exists())
            self.assertFalse((root / '.bernard/bin').exists())
            self.assertEqual(launcher.connect_binary(), SOURCE / '.build/bin/pi-connect')
            self.assertTrue(Path(env['HOME']).is_relative_to(root))
            self.assertTrue(Path(env['GOMODCACHE']).is_relative_to(root))
            (root / '.bernard/home/Bernard-mem/AGENTS.md').write_text('owned rules')
            next_env, _ = launcher.prepare(root, self.values())
            self.assertEqual((root / '.bernard/home/Bernard-mem/AGENTS.md').read_text(), 'owned rules')
            self.assertEqual(json.loads(webchat_file.read_text())['ingress_token'], next_env['BERNARD_MAIN_INGRESS_TOKEN'])
            self.assertNotEqual(next_env['BERNARD_MAIN_INGRESS_TOKEN'], env['BERNARD_MAIN_INGRESS_TOKEN'])
            self.assertEqual((root / 'config/.env').read_text(), persisted_env)

    def test_existing_current_memory_is_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            memory = root / 'Bernard/knowledge'
            memory.mkdir(parents=True)
            (memory / 'existing.md').write_text('existing knowledge')
            launcher.prepare(root, self.values())
            self.assertEqual((memory / 'existing.md').read_text(), 'existing knowledge')

    def test_legacy_fork_host_is_rejected_in_original_connect_mode(self):
        with self.assertRaisesRegex(ValueError, '原版 pi-connect'):
            launcher.validate({**self.values(), 'BERNARD_MAIN_HOST': 'connect'})

    def test_role_models_have_independent_providers_and_a2a_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = self.values()
            for role in launcher.MODEL_ROLES:
                if role == 'BRANCH':
                    continue
                values.update({f'BERNARD_{role}_BASE_URL': f'https://{role.lower()}.example/v1',
                               f'BERNARD_{role}_MODEL': role.lower() + '-model',
                               f'BERNARD_{role}_API_KEY': role.lower() + '-secret'})
            self.pi_branch(root, base_url='https://branch.example/v1', model='branch-model', api_key='branch-secret')
            values.update({'BERNARD_BRANCH_BASE_URL': 'https://branch.example/v1', 'BERNARD_BRANCH_MODEL': 'branch-model'})
            values['BERNARD_ROUTER_THINKING'] = 'minimal'
            values['BERNARD_ROUTER_API'] = 'openai-completions'
            values['BERNARD_A2A_API'] = 'openai-completions'
            expected = dict(values)
            for key in ('BERNARD_BRANCH_BASE_URL', 'BERNARD_BRANCH_MODEL'):
                values.pop(key)
            env, config = launcher.prepare(root, values)
            values = expected
            models = json.loads((root / '.bernard/pi/models.json').read_text())['providers']
            settings = json.loads((root / '.bernard/pi/settings.json').read_text())
            for role in launcher.MODEL_ROLES:
                provider = 'bernard' if role == 'MAIN' else 'bernard-' + role.lower()
                self.assertEqual(models[provider]['baseUrl'], values[f'BERNARD_{role}_BASE_URL'])
                self.assertEqual(models[provider]['models'][0]['id'], values[f'BERNARD_{role}_MODEL'])
                self.assertEqual(models[provider]['apiKey'], f'$BERNARD_{role}_MODEL_API_KEY')
                self.assertEqual(env[f'BERNARD_{role}_MODEL_API_KEY'], role.lower() + '-secret')
                self.assertEqual(settings['bernardModels'][role.lower()], provider + '/' + role.lower() + '-model')
                self.assertNotIn(role.lower() + '-secret', json.dumps(models))
            self.assertIn('bernard/main-model', config.read_text())
            a2a = json.loads((Path(env['BERNARD_A2A_PROFILE']) / 'settings.json').read_text())
            self.assertEqual((a2a['defaultProvider'], a2a['defaultModel']), ('bernard-a2a', 'a2a-model'))
            self.assertIn(str(SOURCE / 'node_modules/@bacnh85/pi-a2a'), a2a['packages'])
            self.assertNotIn(str(SOURCE / 'node_modules/@bacnh85/pi-a2a'), settings['packages'])
            self.assertEqual(settings['bernardModelThinking']['router'], 'minimal')
            self.assertEqual(models['bernard-router']['api'], 'openai-completions')
            self.assertEqual(models['bernard-a2a']['api'], 'openai-completions')
            self.assertEqual(models['bernard']['api'], 'openai-responses')

    def test_role_models_inherit_shared_defaults_and_validate_overrides(self):
        values = self.values()
        models = launcher.role_models(values)
        self.assertEqual(len(models), 5)
        self.assertTrue(all(model['MODEL'] == 'test' for model in models.values()))
        with self.assertRaisesRegex(ValueError, 'A2A_BASE_URL'):
            launcher.validate({**values, 'BERNARD_A2A_BASE_URL': 'file:///invalid'})
        with self.assertRaisesRegex(ValueError, 'pi-branch.json'):
            launcher.validate({**values, 'BERNARD_BRANCH_API': 'unsupported'})
        with self.assertRaisesRegex(ValueError, 'pi-branch.json 的 api'):
            launcher.validate(values, {'base_url': 'http://localhost:1234/v1', 'model': 'm', 'api': 'unsupported'})
        with self.assertRaisesRegex(ValueError, '输出'):
            launcher.validate({**values, 'BERNARD_ROUTER_CONTEXT_WINDOW': '100'})
        independent = {'BERNARD_WEB_TOKEN': 'synthetic'}
        for role in launcher.MODEL_ROLES:
            if role != 'BRANCH':
                independent.update({f'BERNARD_{role}_BASE_URL': 'http://localhost:1234/v1', f'BERNARD_{role}_MODEL': role})
        launcher.validate(independent, {'base_url': 'http://localhost:1234/v1', 'model': 'BRANCH'})

    def test_deepseek_responses_preserves_system_role_in_all_generated_profiles(self):
        for base_url in ['https://api.deepseek.com', 'https://API.DeepSeek.com/v1/']:
            with self.subTest(base_url=base_url), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                values = {**self.values(), 'BERNARD_BASE_URL': base_url,
                          'BERNARD_MODEL': 'deepseek-flash', 'BERNARD_API': 'openai-responses',
                          'BERNARD_CONTEXT_WINDOW': '262144', 'BERNARD_MAX_OUTPUT_TOKENS': '24576'}
                env, _ = launcher.prepare(root, values)
                expected_model = {'id': 'deepseek-flash', 'name': 'deepseek-flash', 'reasoning': True,
                                  'input': ['text', 'image'], 'contextWindow': 262144, 'maxTokens': 24576,
                                  'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0},
                                  'compat': {'supportsDeveloperRole': False}}
                for profile in ['pi', 'pi-a2a']:
                    models = json.loads((root / '.bernard' / profile / 'models.json').read_text())['providers']
                    self.assertEqual(set(models), {'bernard', 'bernard-router', 'bernard-ihub', 'bernard-branch', 'bernard-a2a'})
                    for role in launcher.MODEL_ROLES:
                        provider = 'bernard' if role == 'MAIN' else 'bernard-' + role.lower()
                        self.assertEqual(models[provider], {'baseUrl': base_url,
                                         'apiKey': f'$BERNARD_{role}_MODEL_API_KEY',
                                         'api': 'openai-responses', 'models': [expected_model]})
                        self.assertEqual(env[f'BERNARD_{role}_MODEL_API_KEY'], 'test-secret')
                    self.assertNotIn('test-secret', json.dumps(models))

    def test_deepseek_system_role_compatibility_is_scoped_to_each_official_responses_role(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {**self.values(), 'BERNARD_BASE_URL': 'https://api.deepseek.com',
                      'BERNARD_MODEL': 'deepseek-flash', 'BERNARD_API': 'openai-responses',
                      'BERNARD_ROUTER_BASE_URL': 'https://api.deepseek.com.other.example/v1',
                      'BERNARD_A2A_BASE_URL': 'https://another-provider.example/v1'}
            self.pi_branch(root, base_url='https://api.deepseek.com', model='deepseek-flash', api='openai-completions')
            launcher.prepare(root, values)
            for profile in ['pi', 'pi-a2a']:
                models = json.loads((root / '.bernard' / profile / 'models.json').read_text())['providers']
                self.assertEqual(models['bernard']['models'][0]['compat'], {'supportsDeveloperRole': False})
                for provider in ['bernard-router', 'bernard-branch', 'bernard-a2a']:
                    self.assertNotIn('compat', models[provider]['models'][0])
                    self.assertEqual(models[provider]['models'][0]['id'], 'deepseek-flash')
                self.assertEqual(models['bernard-router']['baseUrl'], values['BERNARD_ROUTER_BASE_URL'])
                self.assertEqual(models['bernard-branch']['api'], 'openai-completions')
                self.assertEqual(models['bernard-a2a']['baseUrl'], values['BERNARD_A2A_BASE_URL'])

    def test_run_state_symlink_cannot_escape(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside:
            root = Path(tmp).resolve()
            (root / '.bernard').symlink_to(outside)
            with self.assertRaises(ValueError):
                launcher.prepare(root, self.values())
            self.assertEqual(list(Path(outside).iterdir()), [])

    def test_validation_rejects_ambiguous_ports_and_partial_feishu(self):
        for update in ({'BERNARD_WEB_PORT': '9810'}, {'BERNARD_FEISHU_ENABLED': 'true'},
                       {'BERNARD_MAX_OUTPUT_TOKENS': '128000'}):
            with self.assertRaises(ValueError):
                launcher.validate({**self.values(), **update})

    def test_old_rule_name_is_not_loaded_or_migrated(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            old = root / '.bernard/home/Bernard-men'
            old.mkdir(parents=True)
            (old / 'AGENTS.md').write_text('OLD_NAME_MUST_NOT_LOAD')
            launcher.prepare(root, self.values())
            current = root / '.bernard/home/Bernard-mem'
            self.assertEqual((old / 'AGENTS.md').read_text(), 'OLD_NAME_MUST_NOT_LOAD')
            self.assertNotIn('OLD_NAME_MUST_NOT_LOAD', (current / 'pi/BERNARD_ENTRY.md').read_text())
            self.assertEqual(launcher.environment(root, self.values())['BERNARD_RULES_ROOT'], str(current))

    def test_prepare_does_not_require_or_recreate_unused_legacy_rule_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.prepare(root, self.values())
            rules = root / '.bernard/home/Bernard-mem'
            names = ('AGENTS.md', 'charter/principles.md', 'charter/evolution/policy.md', 'workshop/WORKSHOP.md')
            for name in names:
                legacy = rules / name
                legacy.parent.mkdir(parents=True, exist_ok=True)
                legacy.write_text('SYNTHETIC_UNUSED_LEGACY_RULE')
                legacy.unlink()
            entry = (rules / 'pi/BERNARD_ENTRY.md').read_bytes()
            launcher.prepare(root, self.values())
            self.assertTrue(all(not (rules / name).exists() for name in names))
            self.assertEqual((rules / 'pi/BERNARD_ENTRY.md').read_bytes(), entry)

    def test_check_creates_no_state_in_caller_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'config').mkdir()
            (root / 'config/.env').write_text('\n'.join(k + '=' + v for k, v in self.values().items()))
            result = subprocess.run([str(SOURCE / 'start.sh'), '--check'], cwd=root,
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([p.name for p in root.iterdir()], ['config'])

    def test_init_creates_private_template_once_without_starting(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            command = [str(SOURCE / 'start.sh'), '--init']
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            generated = (root / 'config/.env').read_text()
            created = launcher.read_env(root / 'config/.env')
            token = created['BERNARD_WEB_TOKEN']
            blank = generated
            for key in launcher.INIT_TOKENS:
                self.assertRegex(created[key], r'^[A-Za-z0-9_-]{43}$')
                self.assertNotIn(created[key], result.stdout + result.stderr)
                blank = blank.replace(key + '=' + created[key], key + '=')
            self.assertEqual(len({created[key] for key in launcher.INIT_TOKENS}), len(launcher.INIT_TOKENS))
            self.assertEqual(blank, (SOURCE / '.env.template').read_text())
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / 'config/.env').read_text(), generated)
            with tempfile.TemporaryDirectory() as another:
                result = subprocess.run(command, cwd=another, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotEqual(launcher.read_env(Path(another) / 'config/.env')['BERNARD_WEB_TOKEN'], token)
            self.assertEqual((root / 'config/.env').stat().st_mode & 0o777, 0o600)
            identity = root / 'Bernard/SOUL.md'
            user = root / 'Bernard/USER.md'
            self.assertEqual(user.stat().st_mode & 0o777, 0o600)
            user.write_text('free user prose')
            environment = root / 'Bernard/ENVIRONMENT.md'
            self.assertEqual(identity.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(str(SOURCE), environment.read_text())
            self.assertNotIn(str(root), environment.read_text())
            self.assertFalse((root / 'Bernard/TEAM.md').exists())
            identity.write_text('user-owned identity')
            environment.write_text(environment.read_text() + '\n本设备用于旅行。\n')
            (root / 'config/.env').write_text('user-owned configuration')
            result = subprocess.run(command, cwd=root, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / 'config/.env').read_text(), 'user-owned configuration')
            self.assertEqual(identity.read_text(), 'user-owned identity')
            self.assertEqual(user.read_text(), 'free user prose')
            self.assertIn('本设备用于旅行。', environment.read_text())
            self.assertEqual({p.name for p in root.iterdir()}, {'config', 'Bernard'})

    def test_legacy_identity_is_copied_once_without_overwriting_documents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'Bernard').mkdir()
            legacy = root / 'Bernard/IDENTITY.md'
            original = '# Arbitrary legacy Markdown\n\nKeep personality and user preferences.\n'
            legacy.write_text(original)
            launcher.instance_documents(root)
            soul = root / 'Bernard/SOUL.md'
            self.assertEqual(soul.read_text(), original)
            self.assertEqual(legacy.read_text(), original)
            soul.write_text('independent soul')
            legacy.write_text('changed legacy')
            launcher.instance_documents(root)
            self.assertEqual(soul.read_text(), 'independent soul')
            self.assertEqual(legacy.read_text(), 'changed legacy')

    def test_init_does_not_require_installed_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(launcher.Path, 'cwd', return_value=Path(tmp)), \
                 patch('sys.argv', ['start.sh', '--init']), \
                 patch.object(launcher, 'require_dependencies', side_effect=AssertionError('must not check dependencies')):
                launcher.main()
            self.assertTrue((Path(tmp) / 'config/.env').is_file())

    def test_role_templates_are_empty_and_initialization_preserves_user_capabilities(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.object(launcher.subprocess, 'run', side_effect=AssertionError('init must not run Node')):
                launcher.initialize(root)
                agents = root / 'config/agents.json'
                mcp = root / 'config/mcp.json'
                self.assertEqual(json.loads(agents.read_text()), {role:{'skills':[], 'mcp':[]} for role in ['main','router','ihub','branch','a2a']})
                self.assertEqual(json.loads(mcp.read_text()), {'mcpServers':{}})
                custom = '{"branch":{"skills":["custom"],"mcp":[]}}\n'
                agents.write_text(custom)
                launcher.initialize(root)
                self.assertEqual(agents.read_text(), custom)
                self.assertFalse((root / '.bernard').exists())

    def test_config_migration_preserves_values_and_converts_legacy_skill_names_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'Bernard/skills/example').mkdir(parents=True)
            (root / 'Bernard/skills/example/SKILL.md').write_text('synthetic skill')
            env = 'BERNARD_API_KEY=synthetic-secret\n'
            (root / '.env').write_text(env)
            (root / 'Bernard/mcp.json').write_text('{"mcpServers":{}}\n')
            (root / 'Bernard/agents.json').write_text('{"branch":{"skills":["example"],"mcp":[]}}')
            launcher.initialize(root)
            agents = (root / 'config/agents.json').read_bytes()
            self.assertEqual(json.loads(agents)['branch']['skills'], ['config/skills/example'])
            self.assertEqual((root / 'config/.env').read_text(), env)
            self.assertEqual((root / 'config/mcp.json').read_text(), '{"mcpServers":{}}\n')
            self.assertTrue((root / 'config/skills/example/SKILL.md').is_file())
            self.assertFalse(launcher.legacy_config_moves(root))
            launcher.initialize(root)
            self.assertEqual((root / 'config/agents.json').read_bytes(), agents)
            self.assertEqual((root / 'config/.env').stat().st_mode & 0o777, 0o600)

    def test_config_migration_conflict_has_no_partial_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'Bernard').mkdir()
            (root / 'config').mkdir()
            (root / '.env').write_text('synthetic old env')
            (root / 'Bernard/agents.json').write_text('{"branch":{"skills":["example"]}}')
            (root / 'config/agents.json').write_text('synthetic conflicting config')
            before = {p.relative_to(root):p.read_bytes() for p in root.rglob('*') if p.is_file()}
            with self.assertRaisesRegex(ValueError, '新旧配置同时存在'):
                launcher.initialize(root)
            self.assertEqual({p.relative_to(root):p.read_bytes() for p in root.rglob('*') if p.is_file()}, before)

    def test_migration_refuses_an_active_instance_and_check_never_migrates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / '.env').write_text('BERNARD_API_KEY=synthetic-secret\n')
            result = subprocess.run([str(SOURCE / 'start.sh'), '--check'], cwd=root, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('检测到旧位置配置', result.stderr)
            self.assertEqual([p.name for p in root.iterdir()], ['.env'])
            (root / '.bernard').mkdir()
            with (root / '.bernard/launcher.lock').open('a') as lock:
                launcher.fcntl.flock(lock, launcher.fcntl.LOCK_EX | launcher.fcntl.LOCK_NB)
                with self.assertRaisesRegex(ValueError, '请先停止'):
                    launcher.migrate_config(root)
            self.assertTrue((root / '.env').is_file())
            self.assertFalse((root / 'config').exists())

    def test_role_validation_is_read_only_and_rejects_unknown_references(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root)
            agents = root / 'config/agents.json'
            custom = '{"branch":{"mcp":["missing"]}}\n'
            agents.write_text(custom)
            with self.assertRaisesRegex(ValueError, '服务未'):
                launcher.check_capabilities(root, self.values())
            self.assertEqual(agents.read_text(), custom)
            self.assertFalse((root / '.bernard').exists())

    def test_mcp_environment_references_receive_env_values_but_cannot_override_runtime_roots(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root)
            (root / 'config/mcp.json').write_text(json.dumps({'mcpServers':{'example':{'command':'synthetic','env':{'TOKEN':'${MCP_TOKEN}','HOME':'${HOME}'}}}}))
            profile = launcher.native_profiles(root, create=True)['codex']
            (profile / 'config.toml').write_text('[model_providers.synthetic]\nenv_key="NATIVE_ONLY"\n'
                                                '[mcp_servers.synthetic]\nenv_vars=["MCP_TOKEN"]\n')
            private = profile / 'executor.env'
            private.write_text('NATIVE_ONLY=synthetic-native-only\n')
            private.chmod(0o600)
            values = {**self.values(), 'MCP_TOKEN':'synthetic-mcp-secret', 'HOME':'/invalid', 'UNREFERENCED_SECRET':'synthetic-unused',
                      'BERNARD_WEBCHAT_ACTIVITY':'0', 'BERNARD_WEBCHAT_REPLY_PREVIEW':'1'}
            env = launcher.environment(root, values)
            self.assertEqual(env['MCP_TOKEN'], 'synthetic-mcp-secret')
            self.assertEqual(env['HOME'], str(root / '.bernard/home'))
            self.assertNotIn('UNREFERENCED_SECRET', env)
            self.assertNotIn('NATIVE_ONLY', env)
            self.assertEqual(env['BERNARD_WEBCHAT_ACTIVITY'], '0')
            self.assertEqual(env['BERNARD_WEBCHAT_REPLY_PREVIEW'], '1')
            native = launcher.native_environment(root, values, 'codex')
            self.assertEqual(native['NATIVE_ONLY'], 'synthetic-native-only')
            self.assertEqual(native['MCP_TOKEN'], 'synthetic-mcp-secret')

    def test_environment_detection_distinguishes_wsl_and_termux_without_guessing_host(self):
        with patch.dict(os.environ, {}, clear=True), \
             patch.object(launcher.platform, 'system', return_value='Linux'), \
             patch.object(launcher.platform, 'release', return_value='test-microsoft-standard'), \
             patch.object(launcher.Path, 'exists', return_value=False):
            text = launcher.environment_description()
            self.assertIn('WSL', text)
            self.assertIn('未自动确认', text)
            self.assertNotIn('宿主系统：Windows', text)
            with patch.dict(os.environ, {'PREFIX': '/data/data/com.termux/files/usr'}):
                self.assertIn('Android / Termux', launcher.environment_description())
            self.assertIn('vm（启动配置声明）', launcher.environment_description('vm'))

    def test_prepare_refreshes_detected_environment_but_preserves_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root)
            filename = root / 'Bernard/ENVIRONMENT.md'
            filename.write_text(filename.read_text() + '\n我的设备说明\n')
            with patch.object(launcher, 'environment_description', return_value='- 当前进程系统：synthetic'):
                launcher.prepare(root, self.values())
            self.assertIn('synthetic', filename.read_text())
            self.assertIn('我的设备说明', filename.read_text())
            filename.write_text('manual text with missing markers')
            with self.assertRaisesRegex(ValueError, '标记不完整'):
                launcher.prepare(root, self.values())
            self.assertEqual(filename.read_text(), 'manual text with missing markers')


if __name__ == '__main__':
    unittest.main()
