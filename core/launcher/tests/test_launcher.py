import importlib.util
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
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
                      'BERNARD_INSTANCE_NAME': 'hermia',
                      'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-0000000000'}
            (root / 'config/.env').write_text(''.join(f'{key}={value}\n' for key, value in values.items()))
            env = {'PATH': os.environ.get('PATH', ''), 'BERNARD_MAIN_HOST': 'broker',
                   'BERNARD_MAIN_INGRESS_TOKEN': 'synthetic-private-ingress', 'BERNARD_WEB_TOKEN': values['BERNARD_WEB_TOKEN']}
            config = root / 'synthetic.toml'
            started, handlers, peers = [], {}, []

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
                for descriptor in kwargs['pass_fds']:
                    peer = launcher.socket.socket(fileno=os.dup(descriptor))
                    self.addCleanup(peer.close)
                    peer.settimeout(1)
                    peer.sendall(b'?')
                    peers.append(peer)
                return Child()

            def saved(path, value):
                if not peers:
                    handlers[launcher.signal.SIGTERM]()

            with patch.object(launcher, 'channel_configs', return_value=[{}]), \
                 patch.object(launcher, 'foreground_stdout', return_value=False) as foreground, \
                 patch.object(launcher, 'json_health', return_value=True), \
                 patch.object(launcher.http.client, 'HTTPConnection', Connection), \
                 patch.object(launcher.subprocess, 'Popen', side_effect=spawn), \
                 patch.object(launcher.signal, 'signal', side_effect=lambda kind, handler: handlers.update({kind: handler})), \
                 patch.object(launcher.os, 'killpg'), patch.object(launcher, 'save_json', side_effect=saved), \
                 patch.object(launcher.time, 'sleep', side_effect=lambda _: handlers[launcher.signal.SIGTERM]()), \
                 patch.object(launcher.os, 'umask'), patch.object(launcher.Path, 'cwd', return_value=root), \
                 patch.object(launcher, 'require_dependencies'), patch.object(launcher, 'prepare', return_value=(env, config)), \
                 patch('builtins.print') as printed:
                flag = '--local-html-preview'
                for args in ([], ['--with-ui'], ['--with-ui', flag]):
                    with self.subTest(args=args), patch('sys.argv', ['start.sh', *args]):
                        started.clear()
                        launcher.main()
                        self.assertEqual(len(started), 3 if args else 2)
                        self.assertEqual([options['cwd'] for _, options in started], [root] * len(started))
                        self.assertEqual([command[1] for command, _ in started if flag in command],
                                         [str(SOURCE / 'connect/webchat/bin/webchat.mjs')] if flag in args else [])
                        for (command, options), service in zip(started[2:], ('webchat',)):
                            expected = [str(SOURCE / f'connect/{service}/bin/{service}.mjs'), '--root', str(root)]
                            if service == 'webchat' and flag in args:
                                expected.append(flag)
                            self.assertEqual(command[1:], expected)
                            self.assertEqual(options['env'], {'PATH': env['PATH']})
                for still_foreground in (True, False):
                    with self.subTest(still_foreground=still_foreground), patch('sys.argv', ['start.sh', '--with-ui']):
                        foreground.side_effect = [True, still_foreground]
                        started.clear()
                        peers.clear()
                        launcher.main()
                        self.assertEqual(len(peers), 1)
                        for (command, options), peer in zip(started[2:], peers, strict=True):
                            self.assertEqual(command[-2:], ['--launcher-login-fd', str(options['pass_fds'][0])])
                            self.assertEqual(options['env'], {'PATH': env['PATH']})
                            self.assertEqual(peer.recv(2), b'+' if still_foreground else b'')
                self.assertTrue(any('Bernard 已启动（实例：hermia）' in str(call.args[0]) for call in printed.call_args_list if call.args))
            with self.assertRaisesRegex(ValueError, 'BERNARD_WEBCHAT_TOKEN'):
                launcher.supervise(root, {'BERNARD_CONNECT_BINARY': str(binary), 'BERNARD_WEB_TOKEN': 'synthetic-pcon-secret'},
                                   {}, root / 'synthetic.toml', with_ui=True)

    def test_broker_main_history_needs_no_separate_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            (root / 'config/main-history.json').write_text('{obsolete and ignored')
            launcher.prepare(root, self.im_values())
            generated = json.loads((root / '.bernard/config/main.json').read_text())
            self.assertNotIn('history', generated)
            self.assertEqual([route['channel'] for route in generated['routes'][:3]],
                             ['bridge:web:bernard', 'bridge:web-admin:bernard', 'webchat:bernard'])
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
            self.assertFalse(any(path.endswith('/core/extensions/main-ingress.ts') for path in settings['extensions']))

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
        selected = launcher.pi_branch_limits({'heap_mb': 128, 'image_budget': {'source': 1048576}, 'semantic_batch': {'thinking': 'low', 'concurrency': 4, 'max_batch_images': 6, 'auto_high_detail_max': 8}})
        self.assertEqual(selected['BERNARD_PI_BRANCH_HEAP_MB'], '128')
        self.assertEqual(json.loads(selected['BERNARD_PI_IMAGE_BUDGET_JSON']), {'source': 1048576})
        self.assertEqual(json.loads(selected['BERNARD_PI_SEMANTIC_BATCH_CONFIG_JSON']), {'thinking': 'low', 'concurrency': 4, 'max_batch_images': 6, 'auto_high_detail_max': 8})
        for branch in (
            {'heap_mb': 1}, {'heap_mb': '128'}, {'image_budget': {'source': 999999999}}, {'image_budget': {'pixels': True}}, {'image_budget': {'unknown': 1}},
            {'semantic_batch': 'bad'},
        ):
            with self.subTest(branch=branch), self.assertRaises(ValueError):
                launcher.pi_branch_limits(branch)
        for legacy in ('BERNARD_BRANCH_MODEL', 'BERNARD_PI_BRANCH_HEAP_MB', 'BERNARD_PI_IMAGE_BUDGET_JSON', 'BERNARD_PI_SEMANTIC_BATCH_CONFIG_JSON'):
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
            models = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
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

    def test_main_steer_window_is_validated_and_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop('BERNARD_MAIN_STEER_WINDOW', None)
                os.environ.pop('BERNARD_MAIN_STEER', None)
                self.assertEqual(launcher.environment(root, {})['BERNARD_MAIN_STEER_WINDOW'], '20')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER_WINDOW': 'off'})['BERNARD_MAIN_STEER_WINDOW'], 'off')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER_WINDOW': 'always'})['BERNARD_MAIN_STEER_WINDOW'], 'always')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER_WINDOW': '13'})['BERNARD_MAIN_STEER_WINDOW'], '13')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER': '0'})['BERNARD_MAIN_STEER_WINDOW'], 'off')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER_WINDOW': '60', 'BERNARD_MAIN_STEER': '0'})['BERNARD_MAIN_STEER_WINDOW'], '60')
            with patch.dict(os.environ, {'BERNARD_MAIN_STEER': '0'}, clear=False):
                os.environ.pop('BERNARD_MAIN_STEER_WINDOW', None)
                self.assertEqual(launcher.environment(root, {})['BERNARD_MAIN_STEER_WINDOW'], 'off')
                self.assertEqual(launcher.environment(root, {'BERNARD_MAIN_STEER_WINDOW': 'always'})['BERNARD_MAIN_STEER_WINDOW'], 'always')
        values = self.values()
        for good in ('', 'off', 'always', '1', '13', '60'):
            with self.subTest(good=good):
                launcher.validate({**values, 'BERNARD_MAIN_STEER_WINDOW': good})
        for bad in ('0', '-1', '1.5', '01', 'true', 'false', 'OFF', 'ALWAYS', 'abc', '99999999999999999'):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'BERNARD_MAIN_STEER_WINDOW'):
                launcher.validate({**values, 'BERNARD_MAIN_STEER_WINDOW': bad})

    def test_ui_tokens_and_ports_are_validated_and_kept_out_of_model_processes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {**self.values(), 'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-0000000000'}
            env = launcher.environment(root, values)
            self.assertNotIn('BERNARD_WEBCHAT_TOKEN', env)
            launcher.validate(values)
            for bad in ({'BERNARD_WEBCHAT_TOKEN': 'short'}, {'BERNARD_WEBCHAT_PORT': '9820'}, {'BERNARD_WEBCHAT_PORT': '99999'}):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    launcher.validate({**values, **bad})

    def test_main_prompts_are_required_and_nonempty(self):
        names = ('main/role.md', 'main/tasks.md', 'common/delivery.md', 'main/reply.md')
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

    def test_model_profiles_validate_secrets_capabilities_and_stable_digests(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            source = {'version':1,'defaults':{'branch:pi-subagents-sdk':'pi-deep'},'profiles':{
                'pi-deep':{'executor':'pi-subagents-sdk','connection_ref':'pi:branch','model':'provider/model',
                           'reasoning':{'level':'high'}}}}
            (root / 'config/model-profiles.json').write_text(json.dumps(source))
            first = launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))
            (root / 'config/model-profiles.json').write_text(json.dumps(source, sort_keys=True, indent=2))
            second = launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))
            self.assertEqual(first['catalog_digest'], second['catalog_digest'])
            self.assertEqual(first['profiles']['pi-deep']['profile_digest'], second['profiles']['pi-deep']['profile_digest'])
            self.assertNotIn('api_key', json.dumps(first).lower())
            source['profiles']['pi-deep']['api_key'] = 'sentinel-secret'
            (root / 'config/model-profiles.json').write_text(json.dumps(source))
            with self.assertRaisesRegex(ValueError, '秘密字段') as caught:
                launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))
            self.assertNotIn('sentinel-secret', str(caught.exception))

    def test_model_profiles_rejects_symlinked_config_parent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            actual = root / 'actual-config'
            actual.mkdir()
            (actual / 'model-profiles.json').write_text(json.dumps({'version':1,'defaults':{},'profiles':{}}))
            (root / 'config').symlink_to(actual, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))

    def test_model_profiles_rejects_symlinked_or_oversized_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            target = root / 'profile-source.json'
            target.write_text(json.dumps({'version':1,'defaults':{},'profiles':{}}))
            source = root / 'config/model-profiles.json'
            source.symlink_to(target)
            with self.assertRaisesRegex(ValueError, '普通文件'):
                launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))
            source.unlink()
            source.write_bytes(b' ' * 262145)
            with self.assertRaisesRegex(ValueError, '256KiB'):
                launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))

    def test_python_projection_digests_match_typescript_parser(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir()
            source = {'version':1,'defaults':{'branch:pi-subagents-sdk':'pi-deep'},'profiles':{
                'pi-deep':{'executor':'pi-subagents-sdk','connection_ref':'pi:branch','model':'provider/model',
                           'reasoning':{'level':'high'}}}}
            (root / 'config/model-profiles.json').write_text(json.dumps(source))
            projected = launcher.model_profiles(root, self.values(), launcher.pi_branch_model({}))
            script = """import {readFileSync} from 'node:fs';
import {parseProjectedRuntimeCatalog} from './core/agent/runtime/runtime-profiles.ts';
const value=parseProjectedRuntimeCatalog(JSON.parse(readFileSync(process.argv[1],'utf8')));
console.log(JSON.stringify({catalog_digest:value.catalog_digest,profile_digest:value.profiles['pi-deep'].profile_digest}));"""
            projected_file = root / 'projected.json'
            projected_file.write_text(json.dumps(projected))
            parsed = json.loads(subprocess.check_output([
                'node', '--experimental-strip-types', '--input-type=module', '-e', script, str(projected_file)
            ], cwd=SOURCE, text=True))
            self.assertEqual(parsed['catalog_digest'], projected['catalog_digest'])
            self.assertEqual(parsed['profile_digest'], projected['profiles']['pi-deep']['profile_digest'])

    def test_prepare_projects_legacy_shadow_profiles_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root, SOURCE)
            self.pi_branch(root, model='legacy-branch', thinking='high')
            projected = launcher.model_profiles(root, self.values(), launcher.read_pi_branch(root))
            self.assertEqual(projected['shadow']['branch']['model'], 'legacy-branch')
            self.assertEqual(projected['shadow']['main']['model'], 'test')
            self.assertEqual(projected['shadow']['branch']['resolved_native_reasoning'], {'thinkingLevel':'high'})
            launcher.prepare(root, self.values())
            runtime = json.loads((root / '.bernard/agent/model-profiles.json').read_text())
            self.assertEqual(runtime, projected)
            self.assertFalse((root / '.bernard/agent/model-profiles.json.new').exists())
            self.assertTrue((SOURCE / 'core/config/model-profiles.schema.json').is_file())

    def test_prepare_projects_versioned_handbook_and_detects_runtime_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root, SOURCE)
            launcher.prepare(root, self.values())
            source = SOURCE / 'docs/BERNARD.md'
            projected = root / '.bernard/docs/BERNARD.md'
            manifest_file = root / '.bernard/docs/manifest.json'
            manifest = json.loads(manifest_file.read_text())
            self.assertEqual(projected.read_bytes(), source.read_bytes())
            self.assertEqual(manifest['handbook_version'], 1)
            self.assertEqual(manifest['profile_schema_version'], 1)
            self.assertEqual(manifest['control_plane_schema_version'], 1)
            self.assertEqual(manifest['compatibility']['runtime_profile_catalog'], 1)
            self.assertEqual(manifest['compatibility']['instance_display_name'], 1)
            self.assertFalse(projected.with_name('BERNARD.md.new').exists())
            self.assertFalse(manifest_file.with_name('manifest.json.new').exists())
            launcher.check_handbook_projection(root, SOURCE)
            manifest_file.write_text(json.dumps({**manifest, 'handbook_version': 99}))
            with self.assertRaisesRegex(ValueError, '自运维手册投影不匹配'):
                launcher.check_handbook_projection(root, SOURCE)

    def test_public_npm_lock_does_not_depend_on_private_registry(self):
        lock = json.loads((SOURCE / 'package-lock.json').read_text())
        for name, package in lock['packages'].items():
            resolved = package.get('resolved', '')
            if resolved.startswith(('http://', 'https://')):
                self.assertEqual(urlsplit(resolved).netloc, 'registry.npmjs.org', name)

    def values(self):
        return {'BERNARD_BASE_URL': 'http://127.0.0.1:12345/v1', 'BERNARD_MODEL': 'test',
                'BERNARD_WEB_TOKEN': 'synthetic-only',
                'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-token-00000',
                'BERNARD_API_KEY': 'test-secret'}

    def im_values(self):
        return {**self.values(), 'BERNARD_FEISHU_ENABLED': 'true',
                'BERNARD_FEISHU_APP_ID': 'synthetic-app', 'BERNARD_FEISHU_APP_SECRET': 'synthetic-secret',
                'BERNARD_FEISHU_OWNER_OPEN_ID': 'synthetic-owner', 'BERNARD_FEISHU_CHAT_ID': 'synthetic-chat'}

    def test_instance_display_name_defaults_validates_and_projects_without_changing_stable_ids(self):
        self.assertEqual(launcher.instance_name(self.values()), 'Hybrid Super Agent')
        for value, expected in [('hermia', 'hermia'), ('  上海 Agent  🚀  ', '上海 Agent  🚀'), ('</script> "quoted"', '</script> "quoted"')]:
            with self.subTest(value=value):
                values = {**self.values(), 'BERNARD_INSTANCE_NAME': value}
                self.assertEqual(launcher.instance_name(values), expected)
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp).resolve()
                    launcher.instance_documents(root, SOURCE)
                    env, _ = launcher.prepare(root, values)
                    self.assertEqual(env['BERNARD_INSTANCE_NAME'], expected)
                    self.assertEqual(json.loads((root / '.bernard/config/instance.json').read_text()), {'version': 1, 'name': expected})
                    webchat = json.loads((root / '.bernard/config/webchat.json').read_text())
                    self.assertEqual(webchat['instance_name'], expected)
                    self.assertEqual((webchat['project'], webchat['channel']), ('bernard', 'webchat:bernard'))
                    launcher.check_instance_display_projection(root, values)
        for invalid in ('', 'x' * 81, 'line\nfeed', '\nwrapped\n', 'tab\tname', '\twrapped\t', 'bidi\u202ename', 'separator\u2028name', '\x00'):
            with self.subTest(invalid=repr(invalid)), self.assertRaisesRegex(ValueError, 'BERNARD_INSTANCE_NAME'):
                launcher.instance_name({**self.values(), 'BERNARD_INSTANCE_NAME': invalid})

    def test_instance_display_projection_detects_stale_prepared_value(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root, SOURCE)
            launcher.prepare(root, self.values())
            with self.assertRaisesRegex(ValueError, 'start.sh --prepare'):
                launcher.check_instance_display_projection(root, {**self.values(), 'BERNARD_INSTANCE_NAME': 'hermia'})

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
                     'http_proxy':'http://global.invalid', 'NODE_USE_ENV_PROXY':'1', 'PATH':os.environ['PATH']}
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
                               ('.bernard/home/.claude/settings.json', 'symlink')]:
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
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / 'instance'
            (root / 'config').mkdir(parents=True)
            outside = Path(tmp).resolve() / 'host.env'
            outside.write_text('OPENAI_API_KEY=synthetic-host-secret\n')
            filename = root / 'config/.env'
            filename.symlink_to(outside)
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
            self.assertEqual(json.loads(filename.read_text()), {'codex-cli': {'proxy': {}}, 'claude-code': {}, 'antigravity-cli': {'proxy': {}}})
            configured = '{"codex-cli":{"collaborationMode":"plan","approvalPolicy":"never"},"claude-code":{"permissionMode":"plan"},"antigravity-cli":{"mode":"plan"}}\n'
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

    def test_native_agy_profile_credentials_proxy_and_model_profiles(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root = base / 'instance'
            root.mkdir()
            binary = base / 'original-agy'
            binary.write_text('#!/bin/sh\nexit 0\n')
            binary.chmod(0o700)
            launcher.instance_documents(root)
            launcher.native_profiles(root, create=True)
            private = root / '.bernard/home/.gemini/executor.env'
            private.write_text(
                f'BERNARD_AGY_EXECUTABLE={json.dumps(str(binary))}\n'
                'GEMINI_API_KEY="instance-agy-key"\n'
                'GOOGLE_GEMINI_BASE_URL="https://gateway.example.test"\n'
            )
            private.chmod(0o600)
            native_cfg = root / 'config/native-executors.json'
            native_cfg.write_text(json.dumps({
                'antigravity-cli': {'mode': 'default', 'proxy': {'HTTPS_PROXY': 'http://127.0.0.1:7890'}},
            }))
            native_cfg.chmod(0o600)
            env = launcher.native_environment(root, self.values(), 'agy')
            self.assertEqual(env['BERNARD_AGY_EXECUTABLE'], str(binary))
            self.assertEqual(env['GEMINI_API_KEY'], 'instance-agy-key')
            self.assertEqual(env['GOOGLE_GEMINI_BASE_URL'], 'https://gateway.example.test')
            self.assertEqual(env['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
            self.assertIn('127.0.0.1', env['NO_PROXY'])
            self.assertIn('localhost', env['NO_PROXY'])
            main_env = launcher.environment(root, self.values())
            self.assertNotIn('GEMINI_API_KEY', main_env)
            self.assertNotIn('GOOGLE_GEMINI_BASE_URL', main_env)
            # Validate model-profiles.json with agy alias and thoughtLevel
            (root / 'config/model-profiles.json').write_text(json.dumps({
                'version': 1,
                'defaults': {'branch:antigravity-cli': 'agy_pro'},
                'profiles': {
                    'agy_pro': {'executor': 'agy', 'connection_ref': 'native:antigravity-cli', 'model': 'gemini-4-neon', 'reasoning': {'level': 'high'}},
                },
            }))
            catalog = launcher.model_profiles(root, self.values(), None)
            self.assertEqual(catalog['profiles']['agy_pro']['executor'], 'antigravity-cli')
            self.assertEqual(catalog['defaults']['branch:antigravity-cli'], 'agy_pro')
            launcher.check_native_executors(root)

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
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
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
            profile = root / '.bernard/pi/profiles/base'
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
            env, config = launcher.prepare(root, self.im_values())
            self.assertTrue(str(config).startswith(str(root)))
            for name in ('HOME', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'BERNARD_AGENT_STATE',
                         'BERNARD_MEM_MEMORY_ROOT', 'TMPDIR', 'XDG_CACHE_HOME'):
                self.assertTrue(Path(env[name]).is_relative_to(root), name)
            self.assertEqual(env['BERNARD_MEM_MEMORY_ROOT'], str(root / 'Bernard'))
            self.assertEqual(env['BERNARD_RULES_ROOT'], str(root / '.bernard/home/Bernard-mem'))
            self.assertFalse((root / '.bernard/core').exists())
            self.assertFalse(any(name.startswith('PHONEPI_') for name in env))
            self.assertFalse((root / '.bernard/pi-a2a').exists())
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
            self.assertNotIn(str(SOURCE / 'core/runtime'), settings['packages'])
            self.assertEqual(env['BERNARD_MODEL_API_KEY'], 'test-secret')
            self.assertNotIn('BERNARD_MAIN_HISTORY_TOKEN', env)
            self.assertNotIn('BERNARD_BRANCH_ONLY', env)
            for f in (root / '.bernard/config').iterdir():
                self.assertNotIn('test-secret', f.read_text())
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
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
                'instance_name': 'Hybrid Super Agent',
                'broker_socket': str(root / '.bernard/agent/broker.sock'),
                'ingress_token': env['BERNARD_MAIN_INGRESS_TOKEN'],
            })
            self.assertEqual((root / 'config/.env').read_text(), persisted_env)
            main = json.loads((root / '.bernard/config/main.json').read_text())
            self.assertEqual(main['routes'][0]['origin'], 'bridge:web:bernard')
            self.assertIn({'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'}, main['routes'])
            self.assertEqual(main['command'][-2:], ['--thinking', launcher.role_models(self.values())['main']['THINKING']])
            self.assertNotIn('test-secret', (root / '.bernard/pi/profiles/base/models.json').read_text())
            self.assertFalse((root / '.bernard/build').exists())
            self.assertFalse((root / '.bernard/bin').exists())
            self.assertEqual(launcher.connect_binary(), SOURCE / '.build/bin/pi-connect')
            self.assertTrue(Path(env['HOME']).is_relative_to(root))
            self.assertTrue(Path(env['GOMODCACHE']).is_relative_to(root))
            (root / '.bernard/home/Bernard-mem/AGENTS.md').write_text('owned rules')
            next_env, _ = launcher.prepare(root, self.im_values())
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

    def test_role_models_have_independent_providers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = self.im_values()
            for role in launcher.MODEL_ROLES:
                if role == 'BRANCH':
                    continue
                values.update({f'BERNARD_{role}_BASE_URL': f'https://{role.lower()}.example/v1',
                               f'BERNARD_{role}_MODEL': role.lower() + '-model',
                               f'BERNARD_{role}_API_KEY': role.lower() + '-secret'})
            self.pi_branch(root, base_url='https://branch.example/v1', model='branch-model', api_key='branch-secret', thinking='minimal', api='openai-completions')
            values.update({'BERNARD_BRANCH_BASE_URL': 'https://branch.example/v1', 'BERNARD_BRANCH_MODEL': 'branch-model'})
            expected = dict(values)
            for key in ('BERNARD_BRANCH_BASE_URL', 'BERNARD_BRANCH_MODEL'):
                values.pop(key)
            env, config = launcher.prepare(root, values)
            values = expected
            models = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
            for role in launcher.MODEL_ROLES:
                provider = 'bernard' if role == 'MAIN' else 'bernard-' + role.lower()
                self.assertEqual(models[provider]['baseUrl'], values[f'BERNARD_{role}_BASE_URL'])
                self.assertEqual(models[provider]['models'][0]['id'], values[f'BERNARD_{role}_MODEL'])
                self.assertEqual(models[provider]['apiKey'], f'$BERNARD_{role}_MODEL_API_KEY')
                self.assertEqual(env[f'BERNARD_{role}_MODEL_API_KEY'], role.lower() + '-secret')
                self.assertEqual(settings['bernardModels'][role.lower()], provider + '/' + role.lower() + '-model')
                self.assertNotIn(role.lower() + '-secret', json.dumps(models))
            self.assertIn('bernard/main-model', config.read_text())
            self.assertFalse((root / '.bernard/pi-a2a').exists())
            self.assertNotIn('BERNARD_A2A_PROFILE', env)
            self.assertEqual(settings['bernardModelThinking']['branch'], 'minimal')
            self.assertEqual(models['bernard-branch']['api'], 'openai-completions')
            self.assertEqual(models['bernard']['api'], 'openai-responses')

    def test_anthropic_and_google_apis_are_accepted_and_mixed_across_roles(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {**self.values(),
                      'BERNARD_MAIN_BASE_URL': 'https://gateway.example/anthropic',
                      'BERNARD_MAIN_MODEL': 'claude-sonnet-4-5',
                      'BERNARD_MAIN_API': 'anthropic-messages',
                      'BERNARD_MAIN_API_KEY': 'anthropic-secret'}
            self.pi_branch(root, base_url='https://gateway.example/google/v1beta', model='gemini-2.5-flash',
                           api='google-generative-ai', api_key='google-secret')
            env, _ = launcher.prepare(root, values)
            models = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
            self.assertEqual(models['bernard']['api'], 'anthropic-messages')
            self.assertEqual(models['bernard']['baseUrl'], 'https://gateway.example/anthropic')
            self.assertNotIn('authHeader', models['bernard'])
            self.assertEqual(models['bernard-branch']['api'], 'google-generative-ai')
            self.assertEqual(models['bernard-branch']['baseUrl'], 'https://gateway.example/google/v1beta')
            self.assertNotIn('authHeader', models['bernard-branch'])
            self.assertNotIn('compat', models['bernard-branch']['models'][0])
            self.assertEqual(env['BERNARD_MAIN_MODEL_API_KEY'], 'anthropic-secret')
            self.assertEqual(env['BERNARD_BRANCH_MODEL_API_KEY'], 'google-secret')

            self.pi_branch(root, base_url='https://gateway.example/google-ultra/v1beta', model='gemini-4-neon',
                           api='google-interactions', api_key='interactions-secret')
            env2, _ = launcher.prepare(root, values)
            models2 = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
            self.assertEqual(models2['bernard-branch']['api'], 'google-interactions')
            self.assertEqual(models2['bernard-branch']['baseUrl'], 'https://gateway.example/google-ultra/v1beta')
            self.assertTrue(models2['bernard-branch']['authHeader'])
            self.assertEqual(env2['BERNARD_BRANCH_MODEL_API_KEY'], 'interactions-secret')

    def test_builtin_google_ai_ultra_oauth_profile_and_native_pi_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir(mode=0o700)
            base_values = {**self.values(),
                           'BERNARD_MAIN_BASE_URL': 'https://gateway.example/anthropic',
                           'BERNARD_MAIN_MODEL': 'claude-sonnet-4-5',
                           'BERNARD_MAIN_API': 'anthropic-messages',
                           'BERNARD_MAIN_API_KEY': 'anthropic-secret',
                           'BERNARD_LLM_PROXY': 'http://127.0.0.1:7897'}
            (root / 'config/.env').write_text('\n'.join(f'{k}={v}' for k, v in base_values.items()) + '\n')
            self.pi_branch(root, base_url='https://gateway.example/anthropic', model='claude-sonnet-4-5',
                           api='anthropic-messages', api_key='anthropic-secret')
            profile_dir = root / 'config/profiles/google-ultra'
            profile_dir.mkdir(parents=True, mode=0o700)
            (profile_dir / '.env').write_text('BERNARD_MAIN_PROVIDER=google-ai-ultra\nBERNARD_MAIN_MODEL=gemini-4-neon\nBERNARD_MAIN_THINKING=high\n')
            branch_override = profile_dir / 'pi-branch.json'
            branch_override.write_text(json.dumps({
                'provider': 'google-ai-ultra', 'model': 'gemini-4-neon', 'thinking': 'high',
                'heap_mb': 192, 'image_budget': {},
            }) + '\n')
            branch_override.chmod(0o600)

            summary = launcher.summarize_instance_profile(root, 'google-ultra')
            self.assertTrue(summary['valid'], summary)
            self.assertEqual(summary['main_model'], 'gemini-4-neon')
            self.assertEqual(summary['main_api'], 'google-ai-ultra/oauth')

            ultra_values = launcher.load_profile_env(root, 'google-ultra')
            # Base auth.json does NOT satisfy a named profile's isolated Pi credentials.
            base_auth = root / '.bernard/pi/profiles/base/auth.json'
            base_auth.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            base_auth.write_text(json.dumps({'google-ai-ultra': {'type': 'oauth', 'access': 'base-a', 'refresh': 'base-r', 'expires': 9999999999999}}))
            base_auth.chmod(0o600)
            with self.assertRaisesRegex(ValueError, 'start\\.sh --profile google-ultra --native pi -- auth login google-ai-ultra'):
                launcher.prepare(root, ultra_values, profile='google-ultra')
            ultra_pi_dir = root / '.bernard/pi/profiles/google-ultra'
            self.assertFalse((ultra_pi_dir / 'models.json').exists())

            auth_file = ultra_pi_dir / 'auth.json'
            auth_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            auth_file.write_text(json.dumps({'google-ai-ultra': {'type': 'oauth', 'access': 'syn-a', 'refresh': 'syn-r', 'expires': 9999999999999}}))
            auth_file.chmod(0o600)

            env, main_config_path = launcher.prepare(root, ultra_values, profile='google-ultra')
            models = json.loads((ultra_pi_dir / 'models.json').read_text())['providers']
            settings = json.loads((ultra_pi_dir / 'settings.json').read_text())
            main_config = json.loads(main_config_path.read_text())
            self.assertEqual(env['PI_CODING_AGENT_DIR'], str(ultra_pi_dir))
            self.assertEqual(env['PI_CODING_AGENT_SESSION_DIR'], str(root / '.bernard/pi/sessions'))
            self.assertEqual(env['BERNARD_MEM_MEMORY_ROOT'], str(root / 'Bernard'))
            self.assertEqual(models, {})
            self.assertEqual(settings['defaultProvider'], 'google-ai-ultra')
            self.assertEqual(settings['defaultModel'], 'gemini-4-neon')
            self.assertEqual(settings['bernardModels'], {
                'main': 'google-ai-ultra/gemini-4-neon',
                'branch': 'google-ai-ultra/gemini-4-neon',
            })
            self.assertIn('google-ai-ultra/gemini-4-neon', main_config['command'])
            self.assertNotIn('BERNARD_MAIN_MODEL_API_KEY', env)
            self.assertNotIn('BERNARD_BRANCH_MODEL_API_KEY', env)

            # Base profile uses .bernard/pi/profiles/base uniformly while sharing sessions and memory root.
            env_base, _ = launcher.prepare(root, base_values, profile='base')
            self.assertEqual(env_base['PI_CODING_AGENT_DIR'], str(root / '.bernard/pi/profiles/base'))
            self.assertEqual(env_base['PI_CODING_AGENT_SESSION_DIR'], str(root / '.bernard/pi/sessions'))
            self.assertEqual(env_base['BERNARD_MEM_MEMORY_ROOT'], str(root / 'Bernard'))

            # Mixed: custom main + google-ai-ultra pi-branch.
            (profile_dir / '.env').write_text('BERNARD_MAIN_PROVIDER=custom\n')
            mixed_values = launcher.load_profile_env(root, 'google-ultra')
            env_mixed, _ = launcher.prepare(root, mixed_values, profile='google-ultra')
            models_mixed = json.loads((ultra_pi_dir / 'models.json').read_text())['providers']
            self.assertEqual(set(models_mixed), {'bernard'})
            self.assertEqual(env_mixed['BERNARD_MAIN_MODEL_API_KEY'], 'anthropic-secret')
            self.assertNotIn('BERNARD_BRANCH_MODEL_API_KEY', env_mixed)

            # Unlisted builtin OAuth model (e.g. gemini-helium before Pi ships it in built-in data)
            # is supplemented once in models.json while preserving OAuth auth semantics.
            (profile_dir / '.env').write_text('BERNARD_MAIN_PROVIDER=google-ai-ultra\nBERNARD_MAIN_MODEL=gemini-helium\nBERNARD_MAIN_THINKING=high\n')
            branch_override.write_text(json.dumps({
                'provider': 'google-ai-ultra', 'model': 'gemini-helium', 'thinking': 'high',
                'heap_mb': 192, 'image_budget': {},
            }) + '\n')
            branch_override.chmod(0o600)
            helium_values = launcher.load_profile_env(root, 'google-ultra')
            with patch.object(launcher, 'installed_builtin_oauth_models', return_value={'gemini-4-hydrogen', 'gemini-4-neon'}):
                launcher.prepare(root, helium_values, profile='google-ultra')
            models_helium = json.loads((ultra_pi_dir / 'models.json').read_text())['providers']
            self.assertEqual(set(models_helium), {'google-ai-ultra'})
            self.assertEqual(len(models_helium['google-ai-ultra']['models']), 1)
            helium_entry = models_helium['google-ai-ultra']['models'][0]
            self.assertEqual(helium_entry['id'], 'gemini-helium')
            self.assertEqual(helium_entry['api'], 'google-interactions')
            self.assertEqual(helium_entry['contextWindow'], 1048576)
            self.assertEqual(helium_entry['maxTokens'], 65536)
            self.assertEqual(helium_entry['thinkingLevelMap']['minimal'], 'minimal')
            self.assertEqual(helium_entry['thinkingLevelMap']['xhigh'], 'xhigh')
            self.assertNotIn('apiKey', models_helium['google-ai-ultra'])
            # Once installed Pi catalog includes gemini-helium, no models.json override is emitted.
            with patch.object(launcher, 'installed_builtin_oauth_models', return_value={'gemini-helium', 'gemini-4-hydrogen'}):
                launcher.prepare(root, helium_values, profile='google-ultra')
            self.assertEqual(json.loads((ultra_pi_dir / 'models.json').read_text())['providers'], {})

            # Validation rejects unsupported builtin providers and slash-qualified model IDs.
            with self.assertRaisesRegex(ValueError, '内置 OAuth 提供方'):
                launcher.validate({**base_values, 'BERNARD_MAIN_PROVIDER': 'unknown-oauth'})
            with self.assertRaisesRegex(ValueError, '不要包含 /'):
                launcher.validate({**base_values, 'BERNARD_MAIN_PROVIDER': 'google-ai-ultra', 'BERNARD_MAIN_MODEL': 'google-ai-ultra/gemini-4-neon'})

            # Native pi env isolates PI_CODING_AGENT_DIR per profile, keeps sessions shared, clears PI_OFFLINE, and forwards BERNARD_LLM_PROXY with loopback NO_PROXY.
            pi_env = launcher.native_environment(root, base_values, 'pi', profile='google-ultra')
            self.assertEqual(pi_env['PI_CODING_AGENT_DIR'], str(ultra_pi_dir))
            self.assertEqual(pi_env['PI_CODING_AGENT_SESSION_DIR'], str(root / '.bernard/pi/sessions'))
            self.assertNotIn('PI_OFFLINE', pi_env)
            self.assertEqual(pi_env['NODE_USE_ENV_PROXY'], '1')
            self.assertEqual(pi_env['HTTPS_PROXY'], 'http://127.0.0.1:7897')
            self.assertEqual(pi_env['HTTP_PROXY'], 'http://127.0.0.1:7897')
            self.assertIn('127.0.0.1', pi_env['NO_PROXY'])
            # Blank BERNARD_LLM_PROXY preserves explicit host NODE_USE_ENV_PROXY=1 and merges loopback NO_PROXY.
            no_llm_proxy_values = {**base_values, 'BERNARD_LLM_PROXY': ''}
            with patch.dict(os.environ, {'NODE_USE_ENV_PROXY': '1', 'HTTPS_PROXY': 'http://127.0.0.1:7899', 'NO_PROXY': '10.0.0.1'}):
                inherited_pi_env = launcher.native_environment(root, no_llm_proxy_values, 'pi', profile='base')
                self.assertEqual(inherited_pi_env['NODE_USE_ENV_PROXY'], '1')
                self.assertEqual(inherited_pi_env['HTTPS_PROXY'], 'http://127.0.0.1:7899')
                self.assertEqual(inherited_pi_env['NO_PROXY'], '10.0.0.1,127.0.0.1,localhost,::1')
            # Without BERNARD_LLM_PROXY or NODE_USE_ENV_PROXY=1, stray host proxy is not inherited.
            with patch.dict(os.environ, {'HTTPS_PROXY': 'http://stray.invalid:7899'}):
                os.environ.pop('NODE_USE_ENV_PROXY', None)
                direct_pi_env = launcher.native_environment(root, no_llm_proxy_values, 'pi', profile='base')
                self.assertNotIn('NODE_USE_ENV_PROXY', direct_pi_env)
                self.assertNotIn('HTTPS_PROXY', direct_pi_env)
            base_pi_env = launcher.native_environment(root, base_values, 'pi', profile='base')
            self.assertEqual(base_pi_env['PI_CODING_AGENT_DIR'], str(root / '.bernard/pi/profiles/base'))
            with self.assertRaisesRegex(ValueError, '--agent-dir'):
                launcher.run_native(root, 'pi', ['--agent-dir', '/tmp'], profile='google-ultra')

    def test_role_models_inherit_shared_defaults_and_validate_overrides(self):
        values = self.values()
        models = launcher.role_models(values)
        self.assertEqual(len(models), 2)
        self.assertTrue(all(model['MODEL'] == 'test' for model in models.values()))
        with self.assertRaisesRegex(ValueError, 'MAIN_BASE_URL'):
            launcher.validate({**values, 'BERNARD_MAIN_BASE_URL': 'file:///invalid'})
        with self.assertRaisesRegex(ValueError, 'pi-branch.json'):
            launcher.validate({**values, 'BERNARD_BRANCH_API': 'unsupported'})
        with self.assertRaisesRegex(ValueError, 'pi-branch.json 的 api'):
            launcher.validate(values, {'base_url': 'http://localhost:1234/v1', 'model': 'm', 'api': 'unsupported'})
        with self.assertRaisesRegex(ValueError, '输出'):
            launcher.validate({**values, 'BERNARD_MAIN_CONTEXT_WINDOW': '100'})
        independent = {'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-token-00000'}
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
                models = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
                self.assertEqual(set(models), {'bernard', 'bernard-branch'})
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
                      'BERNARD_MODEL': 'deepseek-flash', 'BERNARD_API': 'openai-responses'}
            self.pi_branch(root, base_url='https://api.deepseek.com', model='deepseek-flash', api='openai-completions')
            launcher.prepare(root, values)
            models = json.loads((root / '.bernard/pi/profiles/base/models.json').read_text())['providers']
            self.assertEqual(models['bernard']['models'][0]['compat'], {'supportsDeveloperRole': False})
            self.assertNotIn('compat', models['bernard-branch']['models'][0])
            self.assertEqual(models['bernard-branch']['models'][0]['id'], 'deepseek-flash')
            self.assertEqual(models['bernard-branch']['api'], 'openai-completions')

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
            self.assertEqual(created['BERNARD_INSTANCE_NAME'], 'Hybrid Super Agent')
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
                self.assertEqual(json.loads(agents.read_text()), {role:{'skills':[], 'mcp':[]} for role in ['main','branch']})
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

    def test_webchat_only_mode_validates_prepares_and_cleans_stale_connect_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {k: v for k, v in self.values().items() if k != 'BERNARD_WEB_TOKEN'}
            # Missing BERNARD_WEBCHAT_TOKEN without IM is rejected.
            with self.assertRaisesRegex(ValueError, 'BERNARD_WEBCHAT_TOKEN'):
                launcher.validate({k: v for k, v in values.items() if k != 'BERNARD_WEBCHAT_TOKEN'})
            # IM enabled still requires BERNARD_WEB_TOKEN.
            with self.assertRaisesRegex(ValueError, 'BERNARD_WEB_TOKEN'):
                launcher.validate({k: v for k, v in self.im_values().items() if k != 'BERNARD_WEB_TOKEN'})
            # Prepare with IM first so stale connect files exist.
            _, im_cfg = launcher.prepare(root, self.im_values())
            self.assertEqual(im_cfg, root / '.bernard/config/connect.toml')
            self.assertTrue((root / '.bernard/config/connect.toml').is_file())
            connect_toml = (root / '.bernard/config/connect.toml').read_text()
            self.assertIn('name = "profile"', connect_toml)
            self.assertIn('name = "login-google"', connect_toml)
            self.assertIn('prompt = "/login-google {{args}}"', connect_toml)
            self.assertTrue((root / '.bernard/config/pi-connect-adapter').is_file())
            # Switch to Webchat-only (no IM, no BERNARD_WEB_TOKEN).
            launcher.validate(values)
            env, config = launcher.prepare(root, values)
            self.assertEqual(config, root / '.bernard/config/main.json')
            self.assertFalse((root / '.bernard/config/connect.toml').exists())
            self.assertFalse((root / '.bernard/config/pi-connect-adapter').exists())
            main_cfg = json.loads(config.read_text())
            self.assertEqual(main_cfg['routes'], [{'channel': 'webchat:bernard', 'origin': 'webchat:bernard', 'delivery': 'catalog'}])
            self.assertEqual(main_cfg['previous_owner_route'], 'webchat:bernard')
            webchat_cfg = json.loads((root / '.bernard/config/webchat.json').read_text())
            self.assertEqual(webchat_cfg['channel'], 'webchat:bernard')
            self.assertEqual(webchat_cfg['ingress_token'], env['BERNARD_MAIN_INGRESS_TOKEN'])

    def test_webchat_only_supervise_skips_connect_and_starts_webchat_without_im_or_connect_binary(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / '.bernard/logs').mkdir(parents=True)
            (root / 'config').mkdir()
            values = {k: v for k, v in self.values().items() if k != 'BERNARD_WEB_TOKEN'}
            values.update({'BERNARD_INSTANCE_NAME': 'webchat-solo',
                           'BERNARD_WEBCHAT_TOKEN': 'synthetic-webchat-0000000000'})
            (root / 'config/.env').write_text(''.join(f'{key}={value}\n' for key, value in values.items()))
            env = {'PATH': os.environ.get('PATH', ''), 'BERNARD_MAIN_HOST': 'broker',
                   'BERNARD_MAIN_INGRESS_TOKEN': 'synthetic-private-ingress'}
            config = root / '.bernard/config/main.json'
            started, handlers, peers, saved_meta = [], {}, [], {}

            class Child:
                pid = 987654
                def poll(self):
                    return None
                def wait(self, timeout):
                    return 0

            def spawn(command, **kwargs):
                started.append((command, kwargs))
                for descriptor in kwargs['pass_fds']:
                    peer = launcher.socket.socket(fileno=os.dup(descriptor))
                    self.addCleanup(peer.close)
                    peer.settimeout(1)
                    peer.sendall(b'?')
                    peers.append(peer)
                return Child()

            def saved(path, value):
                saved_meta[Path(path).name] = value
                if not peers:
                    handlers[launcher.signal.SIGTERM]()

            with patch.object(launcher, 'connect_binary', return_value=root / 'missing-pi-connect'), \
                 patch.object(launcher, 'foreground_stdout', return_value=False) as foreground, \
                 patch.object(launcher, 'json_health', return_value=True), \
                 patch.object(launcher.subprocess, 'Popen', side_effect=spawn), \
                 patch.object(launcher.signal, 'signal', side_effect=lambda kind, handler: handlers.update({kind: handler})), \
                 patch.object(launcher.os, 'killpg'), patch.object(launcher, 'save_json', side_effect=saved), \
                 patch.object(launcher.time, 'sleep', side_effect=lambda _: handlers[launcher.signal.SIGTERM]()), \
                 patch.object(launcher.os, 'umask'), patch.object(launcher.Path, 'cwd', return_value=root), \
                 patch.object(launcher, 'require_dependencies'), patch.object(launcher, 'prepare', return_value=(env, config)), \
                 patch('builtins.print') as printed:
                flag = '--local-html-preview'
                for args, expected_ui in [([], ('webchat',)), (['--with-ui'], ('webchat',)), (['--with-ui', flag], ('webchat',))]:
                    with self.subTest(args=args), patch('sys.argv', ['start.sh', *args]):
                        started.clear()
                        saved_meta.clear()
                        launcher.main()
                        self.assertEqual(len(started), 1 + len(expected_ui))
                        self.assertIn('broker.ts', started[0][0][2])
                        self.assertEqual(saved_meta['launcher.json']['mode'], 'webchat-only')
                        self.assertNotIn('connect', saved_meta['launcher.json']['children'])
                        for (command, options), service in zip(started[1:], expected_ui, strict=True):
                            expected = [str(SOURCE / f'connect/{service}/bin/{service}.mjs'), '--root', str(root)]
                            if service == 'webchat' and flag in args:
                                expected.append(flag)
                            self.assertEqual(command[1:], expected)
                            self.assertEqual(options['env'], {'PATH': env['PATH']})
                with patch('sys.argv', ['start.sh']):
                    foreground.side_effect = [True, True]
                    started.clear()
                    peers.clear()
                    launcher.main()
                    self.assertEqual(len(peers), 1)
                    self.assertEqual(peers[0].recv(2), b'+')
                self.assertTrue(any('Webchat 模式，未启用 IM，实例：webchat-solo' in str(call.args[0]) for call in printed.call_args_list if call.args))
            with self.assertRaisesRegex(ValueError, 'BERNARD_WEBCHAT_TOKEN'):
                launcher.supervise(root, {k: v for k, v in values.items() if k != 'BERNARD_WEBCHAT_TOKEN'},
                                   env, config, with_ui=False)

    def test_branch_only_mode_validates_and_prepares_without_im_or_web_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            values = {k: v for k, v in self.values().items() if not k.startswith('BERNARD_FEISHU_') and k != 'BERNARD_WEB_TOKEN'}
            with self.assertRaisesRegex(ValueError, 'BERNARD_UPSTREAM_TOKEN'):
                launcher.validate(values, branch_only=True)
            values['BERNARD_UPSTREAM_TOKEN'] = 'upstream-secret-token-1234567890'
            launcher.validate(values, branch_only=True)
            env, config = launcher.prepare(root, values, branch_only=True)
            self.assertEqual(config, root / '.bernard/config/main.json')
            self.assertEqual(env['BERNARD_UPSTREAM_TOKEN'], 'upstream-secret-token-1234567890')
            self.assertEqual(env['BERNARD_BRANCH_ONLY'], '1')
            main_cfg = json.loads(config.read_text())
            self.assertEqual(main_cfg['routes'], [])
            self.assertNotIn('history', main_cfg)
            settings = json.loads((root / '.bernard/pi/profiles/base/settings.json').read_text())
            self.assertFalse(any(path.endswith('/core/extensions/main-ingress.ts') for path in settings['extensions']))
            self.assertFalse((root / '.bernard/config/webchat.json').exists())
            self.assertFalse((root / '.bernard/config/connect.toml').exists())
            projected = json.loads((root / '.bernard/agent/branch-instances.json').read_text())
            self.assertEqual(projected, {'instances': []})

    def test_branch_instances_config_validates_projects_and_strips_tokens_from_native_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root, SOURCE)
            peer_sock = str((root.parent / 'peer-domain.sock').resolve())
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [{
                    'id': 'research',
                    'responsibility': '深度研究与资料核查',
                    'enabled': True,
                    'transport': {'type': 'unix_socket', 'socket': peer_sock},
                    'auth_token_env': 'BERNARD_BRANCH_RESEARCH_TOKEN',
                    'max_inflight': 2,
                }]
            }))
            values = {
                **self.values(),
                'BERNARD_UPSTREAM_TOKEN': 'upstream-self-token-123456789012',
                'BERNARD_BRANCH_RESEARCH_TOKEN': 'research-child-token-123456789012',
            }
            env, _ = launcher.prepare(root, values)
            self.assertEqual(env['BERNARD_UPSTREAM_TOKEN'], 'upstream-self-token-123456789012')
            self.assertEqual(env['BERNARD_BRANCH_RESEARCH_TOKEN'], 'research-child-token-123456789012')
            projected = json.loads((root / '.bernard/agent/branch-instances.json').read_text())
            self.assertEqual(projected['instances'][0]['id'], 'research')
            self.assertEqual(projected['instances'][0]['max_inflight'], 2)
            native = launcher.native_environment(root, values, 'codex')
            self.assertNotIn('BERNARD_UPSTREAM_TOKEN', native)
            self.assertNotIn('BERNARD_BRANCH_RESEARCH_TOKEN', native)
            # Self-socket must be rejected
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [{
                    'id': 'self_loop',
                    'responsibility': 'invalid self loop',
                    'enabled': True,
                    'transport': {'type': 'unix_socket', 'socket': str((root / '.bernard/agent/broker.sock').resolve())},
                    'auth_token_env': 'BERNARD_SELF_TOKEN',
                }]
            }))
            with self.assertRaisesRegex(ValueError, '不能指向自身'):
                launcher.branch_instances_config(root)

    def test_branch_instances_autostart_config_validation_and_derivation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            launcher.instance_documents(root, SOURCE)
            child_a = (root.parent / 'child-a').resolve()
            child_b = (root.parent / 'child-b').resolve()
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [
                    {
                        'id': 'arch',
                        'responsibility': '架构设计',
                        'enabled': True,
                        'autostart': True,
                        'transport': {'type': 'unix_socket', 'socket': str(child_a / '.bernard/agent/broker.sock')},
                        'auth_token_env': 'BERNARD_BRANCH_ARCH_TOKEN',
                    },
                    {
                        'id': 'ui',
                        'responsibility': '交互界面',
                        'enabled': True,
                        'autostart': True,
                        'run_root': str(child_b),
                        'transport': {'type': 'unix_socket', 'socket': str(child_b / 'custom.sock')},
                        'auth_token_env': 'BERNARD_BRANCH_UI_TOKEN',
                    },
                ]
            }))
            cfg = launcher.branch_instances_config(root)
            self.assertEqual(cfg['instances'][0]['autostart'], True)
            self.assertEqual(cfg['instances'][0]['run_root'], str(child_a))
            self.assertEqual(cfg['instances'][1]['run_root'], str(child_b))

            # Non-standard socket without run_root fails when autostart=true
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [{
                    'id': 'bad_sock',
                    'responsibility': 'x',
                    'autostart': True,
                    'transport': {'type': 'unix_socket', 'socket': str(child_b / 'custom.sock')},
                    'auth_token_env': 'BERNARD_BRANCH_X_TOKEN',
                }]
            }))
            with self.assertRaisesRegex(ValueError, '须指定 run_root'):
                launcher.branch_instances_config(root)

            # Non-boolean autostart fails
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [{
                    'id': 'bad_bool',
                    'responsibility': 'x',
                    'autostart': 'true',
                    'transport': {'type': 'unix_socket', 'socket': str(child_a / '.bernard/agent/broker.sock')},
                    'auth_token_env': 'BERNARD_BRANCH_X_TOKEN',
                }]
            }))
            with self.assertRaisesRegex(ValueError, 'autostart 必须为布尔值'):
                launcher.branch_instances_config(root)

            # Self run_root fails
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [{
                    'id': 'self_root',
                    'responsibility': 'x',
                    'autostart': True,
                    'run_root': str(root),
                    'transport': {'type': 'unix_socket', 'socket': str(child_a / '.bernard/agent/broker.sock')},
                    'auth_token_env': 'BERNARD_BRANCH_X_TOKEN',
                }]
            }))
            with self.assertRaisesRegex(ValueError, 'run_root 不能指向自身'):
                launcher.branch_instances_config(root)

            # Duplicate autostart run_root fails
            (root / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [
                    {'id': 'dup1', 'responsibility': 'a', 'autostart': True, 'run_root': str(child_a),
                     'transport': {'type': 'unix_socket', 'socket': str(child_a / 'a.sock')}, 'auth_token_env': 'BERNARD_BRANCH_A_TOKEN'},
                    {'id': 'dup2', 'responsibility': 'b', 'autostart': True, 'run_root': str(child_a),
                     'transport': {'type': 'unix_socket', 'socket': str(child_a / 'b.sock')}, 'auth_token_env': 'BERNARD_BRANCH_B_TOKEN'},
                ]
            }))
            with self.assertRaisesRegex(ValueError, 'run_root 重复'):
                launcher.branch_instances_config(root)

    def test_no_branches_flag_rejected_with_non_start_modes(self):
        result = subprocess.run(
            [sys.executable, str(SOURCE / 'core/launcher/main.py'), '--check', '--no-branches'],
            capture_output=True, text=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--no-branches', result.stderr)

    def test_start_autostart_branches_reuses_spawns_isolates_failures_and_guards_cycles(self):
        with tempfile.TemporaryDirectory(dir='/tmp', prefix='b-auto-') as tmp:
            base = Path(tmp).resolve()
            parent = base / 'parent'
            (parent / '.bernard/logs').mkdir(parents=True)
            reused_dir = base / 'reused'
            spawn_dir = base / 'spawned'
            fail_dir = base / 'fail_exit'
            timeout_dir = base / 'timeout'
            missing_dir = base / 'missing_env'
            cycle_dir = base / 'cycle'
            for d in (reused_dir, spawn_dir, fail_dir, timeout_dir, cycle_dir):
                (d / 'config').mkdir(parents=True)
                (d / 'config/.env').write_text('BERNARD_UPSTREAM_TOKEN=synthetic-token-123456789012\n')
            missing_dir.mkdir(parents=True)

            # Live health socket for already-running reused_dir
            reused_sock = reused_dir / '.bernard/agent/broker.sock'
            reused_sock.parent.mkdir(parents=True)
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(reused_sock))
            srv.listen(5)
            stop_srv = threading.Event()

            def serve_health():
                srv.settimeout(0.2)
                while not stop_srv.is_set():
                    try:
                        conn, _ = srv.accept()
                    except socket.timeout:
                        continue
                    except OSError:
                        break
                    with conn:
                        conn.recv(1024)
                        conn.sendall(b'{"ok":true}\n')

            t = threading.Thread(target=serve_health, daemon=True)
            t.start()

            spawned_calls = []
            real_popen = subprocess.Popen

            def fake_popen(cmd, *, cwd, env, **kwargs):
                cwd_path = Path(cwd).resolve()
                spawned_calls.append((cwd_path, cmd, dict(env)))
                if cwd_path == spawn_dir:
                    sock_file = cwd_path / '.bernard/agent/broker.sock'
                    sock_file.parent.mkdir(parents=True, exist_ok=True)
                    script = (
                        "import socket, time, signal, sys\n"
                        "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
                        f"s.bind({str(sock_file)!r})\n"
                        "s.listen(5)\n"
                        "s.settimeout(0.2)\n"
                        "alive = True\n"
                        "def stop(*_): global alive; alive = False\n"
                        "signal.signal(signal.SIGTERM, stop)\n"
                        "while alive:\n"
                        "  try: c, _ = s.accept()\n"
                        "  except socket.timeout: continue\n"
                        "  with c: c.recv(1024); c.sendall(b'{\"ok\":true}\\n')\n"
                    )
                    return real_popen([sys.executable, '-c', script], cwd=cwd, env=env, **kwargs)
                if cwd_path == fail_dir:
                    return real_popen([sys.executable, '-c', 'import sys; sys.exit(3)'], cwd=cwd, env=env, **kwargs)
                if cwd_path == timeout_dir:
                    return real_popen([sys.executable, '-c', 'import time; time.sleep(30)'], cwd=cwd, env=env, **kwargs)
                raise AssertionError(f'unexpected spawn for {cwd_path}')

            instances_cfg = {'instances': [
                {'id': 'reused', 'responsibility': 'r', 'enabled': True, 'autostart': True,
                 'run_root': str(reused_dir), 'transport': {'type': 'unix_socket', 'socket': str(reused_sock)}, 'auth_token_env': 'TOK_1'},
                {'id': 'spawned', 'responsibility': 's', 'enabled': True, 'autostart': True,
                 'run_root': str(spawn_dir), 'transport': {'type': 'unix_socket', 'socket': str(spawn_dir / '.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_2'},
                {'id': 'disabled_one', 'responsibility': 'd', 'enabled': False, 'autostart': True,
                 'run_root': str(base / 'disabled'), 'transport': {'type': 'unix_socket', 'socket': str(base / 'disabled/.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_3'},
                {'id': 'manual_one', 'responsibility': 'm', 'enabled': True, 'autostart': False,
                 'run_root': str(base / 'manual'), 'transport': {'type': 'unix_socket', 'socket': str(base / 'manual/.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_4'},
                {'id': 'cycle_one', 'responsibility': 'c', 'enabled': True, 'autostart': True,
                 'run_root': str(cycle_dir), 'transport': {'type': 'unix_socket', 'socket': str(cycle_dir / '.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_5'},
                {'id': 'missing_one', 'responsibility': 'x', 'enabled': True, 'autostart': True,
                 'run_root': str(missing_dir), 'transport': {'type': 'unix_socket', 'socket': str(missing_dir / '.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_6'},
                {'id': 'fail_one', 'responsibility': 'f', 'enabled': True, 'autostart': True,
                 'run_root': str(fail_dir), 'transport': {'type': 'unix_socket', 'socket': str(fail_dir / '.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_7'},
                {'id': 'timeout_one', 'responsibility': 't', 'enabled': True, 'autostart': True,
                 'run_root': str(timeout_dir), 'transport': {'type': 'unix_socket', 'socket': str(timeout_dir / '.bernard/agent/broker.sock')}, 'auth_token_env': 'TOK_8'},
            ]}
            logs = []
            base_env = {
                'PATH': os.environ.get('PATH', ''),
                'BERNARD_WEB_TOKEN': 'secret-must-not-leak',
                'BERNARD_UPSTREAM_TOKEN': 'secret-must-not-leak',
                'BERNARD_AUTOSTART_VISITED': json.dumps([str(cycle_dir)]),
            }
            managed = []
            try:
                managed, reused = launcher.start_autostart_branches(
                    parent, instances_cfg, logs, source=SOURCE, branch_timeout=1.2,
                    popen=fake_popen, base_env=base_env,
                )
                self.assertEqual([cid for cid, _ in reused], ['reused'])
                self.assertEqual([cid for cid, _, _ in managed], ['spawned'])
                # Verify reused, disabled, manual, cycle, missing were NOT spawned
                spawned_roots = {r for r, _, _ in spawned_calls}
                self.assertEqual(spawned_roots, {spawn_dir, fail_dir, timeout_dir})
                # Verify spawned command & sanitized environment
                spawn_entry = next(item for item in spawned_calls if item[0] == spawn_dir)
                self.assertEqual(spawn_entry[1], [sys.executable, str(SOURCE / 'core/launcher/main.py'), '--branch-only'])
                self.assertNotIn('BERNARD_WEB_TOKEN', spawn_entry[2])
                self.assertNotIn('BERNARD_UPSTREAM_TOKEN', spawn_entry[2])
                visited_passed = set(json.loads(spawn_entry[2]['BERNARD_AUTOSTART_VISITED']))
                self.assertIn(str(parent), visited_passed)
                self.assertIn(str(cycle_dir), visited_passed)
                # Managed child is running and healthy; stop_process_groups terminates it cleanly
                spawned_proc = managed[0][1]
                self.assertIsNone(spawned_proc.poll())
                launcher.stop_process_groups([spawned_proc], timeout=5)
                self.assertIsNotNone(spawned_proc.poll())
                # Reused server is STILL healthy (untouched)
                self.assertTrue(launcher.json_health(reused_sock))
            finally:
                launcher.stop_process_groups([p for _, p, _ in managed], timeout=5)
                for f in logs:
                    f.close()
                stop_srv.set()
                srv.close()
                t.join(timeout=2)

    def test_supervise_branch_only_autostarts_reuses_survives_child_exit_and_stops_managed(self):
        with tempfile.TemporaryDirectory(dir='/tmp', prefix='b-sup-') as tmp:
            base = Path(tmp).resolve()
            parent = base / 'p'
            child_auto = base / 'c1'
            child_ext = base / 'c2'
            child_bad = base / 'c3'
            child_crash = base / 'c4'
            for d in (parent, child_auto, child_ext, child_crash):
                d.mkdir(parents=True)
                launcher.instance_documents(d, SOURCE)
            child_bad.mkdir(parents=True)

            def write_branch_env(d, tok, extra=None):
                vals = {
                    'BERNARD_BASE_URL': 'http://127.0.0.1:19999/v1',
                    'BERNARD_API_KEY': 'synthetic-key',
                    'BERNARD_MODEL': 'gpt-5',
                    'BERNARD_API': 'openai-responses',
                    'BERNARD_UPSTREAM_TOKEN': tok,
                    **(extra or {}),
                }
                (d / 'config/.env').write_text(''.join(f'{k}={json.dumps(v)}\n' for k, v in vals.items()), encoding='utf-8')
                os.chmod(d / 'config/.env', 0o600)

            tok_p = 'parent-upstream-token-123456789012'
            tok_c1 = 'child1-upstream-token-123456789012'
            tok_c2 = 'child2-upstream-token-123456789012'
            tok_c4 = 'child4-upstream-token-123456789012'
            write_branch_env(child_auto, tok_c1)
            write_branch_env(child_ext, tok_c2)
            write_branch_env(child_crash, tok_c4)
            write_branch_env(parent, tok_p, {
                'BERNARD_BRANCH_C1_TOKEN': tok_c1,
                'BERNARD_BRANCH_C2_TOKEN': tok_c2,
                'BERNARD_BRANCH_C3_TOKEN': 'missing-child-token-12345678901234',
                'BERNARD_BRANCH_C4_TOKEN': tok_c4,
            })
            (parent / 'config/branch-instances.json').write_text(json.dumps({
                'instances': [
                    {'id': 'c1', 'responsibility': 'auto child', 'enabled': True, 'autostart': True,
                     'transport': {'type': 'unix_socket', 'socket': str(child_auto / '.bernard/agent/broker.sock')},
                     'auth_token_env': 'BERNARD_BRANCH_C1_TOKEN'},
                    {'id': 'c2', 'responsibility': 'external reused child', 'enabled': True, 'autostart': True,
                     'transport': {'type': 'unix_socket', 'socket': str(child_ext / '.bernard/agent/broker.sock')},
                     'auth_token_env': 'BERNARD_BRANCH_C2_TOKEN'},
                    {'id': 'c3', 'responsibility': 'missing child', 'enabled': True, 'autostart': True,
                     'transport': {'type': 'unix_socket', 'socket': str(child_bad / '.bernard/agent/broker.sock')},
                     'auth_token_env': 'BERNARD_BRANCH_C3_TOKEN'},
                    {'id': 'c4', 'responsibility': 'crashable child', 'enabled': True, 'autostart': True,
                     'transport': {'type': 'unix_socket', 'socket': str(child_crash / '.bernard/agent/broker.sock')},
                     'auth_token_env': 'BERNARD_BRANCH_C4_TOKEN'},
                ]
            }), encoding='utf-8')

            def wait_health(sock_path, timeout=20.0):
                deadline = time.monotonic() + timeout
                while time.monotonic() < deadline:
                    try:
                        if launcher.json_health(sock_path):
                            return True
                    except (OSError, ValueError):
                        pass
                    time.sleep(0.15)
                return False

            ext_proc = subprocess.Popen(
                [sys.executable, str(SOURCE / 'core/launcher/main.py'), '--branch-only'],
                cwd=child_ext, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=True, text=True,
            )
            parent_proc = None
            try:
                self.assertTrue(wait_health(child_ext / '.bernard/agent/broker.sock'), 'external child broker did not start')
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline and not (child_ext / '.bernard/launcher.json').is_file():
                    self.assertIsNone(ext_proc.poll(), 'external child exited unexpectedly')
                    time.sleep(0.1)
                ext_broker_pid = json.loads((child_ext / '.bernard/launcher.json').read_text())['children']['broker']

                parent_proc = subprocess.Popen(
                    [sys.executable, str(SOURCE / 'core/launcher/main.py'), '--branch-only'],
                    cwd=parent, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    start_new_session=True, text=True,
                )
                self.assertTrue(wait_health(parent / '.bernard/agent/broker.sock'), 'parent broker did not start')
                # Wait until launcher.json is written (after autostart completes)
                deadline = time.monotonic() + 25.0
                while time.monotonic() < deadline and not (parent / '.bernard/launcher.json').is_file():
                    self.assertIsNone(parent_proc.poll(), 'parent exited unexpectedly during startup')
                    time.sleep(0.15)
                meta = json.loads((parent / '.bernard/launcher.json').read_text())
                self.assertTrue(meta['branch_instances']['c1']['managed'])
                self.assertTrue(meta['branch_instances']['c4']['managed'])
                self.assertTrue(meta['branch_instances']['c2']['reused'])
                self.assertNotIn('c3', meta['branch_instances'])
                self.assertTrue(wait_health(child_auto / '.bernard/agent/broker.sock', timeout=5.0))
                self.assertTrue(wait_health(child_crash / '.bernard/agent/broker.sock', timeout=5.0))
                self.assertEqual(json.loads((child_ext / '.bernard/launcher.json').read_text())['children']['broker'], ext_broker_pid)

                # Kill managed child c4 mid-run: parent and c1 MUST keep running!
                c4_pid = meta['branch_instances']['c4']['pid']
                os.killpg(c4_pid, signal.SIGKILL)
                time.sleep(0.8)
                self.assertIsNone(parent_proc.poll(), 'parent must survive managed child crash')
                self.assertTrue(launcher.json_health(parent / '.bernard/agent/broker.sock'))
                self.assertTrue(launcher.json_health(child_auto / '.bernard/agent/broker.sock'))

                # Stop parent with SIGTERM: c1 must be stopped cleanly, c2 (reused) must stay alive!
                os.killpg(parent_proc.pid, signal.SIGTERM)
                out, err = parent_proc.communicate(timeout=15)
                self.assertIn('已自动拉起分支实例：c1', out)
                self.assertIn('复用已运行的分支实例：c2', out)
                self.assertIn('分支实例 c3 启动失败', err)
                self.assertIn('分支实例 c4 已退出', err)
                c1_pid = meta['branch_instances']['c1']['pid']
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    try:
                        os.kill(c1_pid, 0)
                    except ProcessLookupError:
                        break
                    time.sleep(0.1)
                with self.assertRaises(ProcessLookupError):
                    os.kill(c1_pid, 0)
                self.assertTrue(launcher.json_health(child_ext / '.bernard/agent/broker.sock'))

                # Also verify --no-branches does NOT autostart c1
                parent_proc = subprocess.Popen(
                    [sys.executable, str(SOURCE / 'core/launcher/main.py'), '--branch-only', '--no-branches'],
                    cwd=parent, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    start_new_session=True, text=True,
                )
                deadline = time.monotonic() + 20.0
                while time.monotonic() < deadline and not (parent / '.bernard/launcher.json').is_file():
                    self.assertIsNone(parent_proc.poll())
                    time.sleep(0.15)
                meta2 = json.loads((parent / '.bernard/launcher.json').read_text())
                self.assertEqual(meta2['branch_instances'], {})
                with self.assertRaises((OSError, ValueError)):
                    launcher.json_health(child_auto / '.bernard/agent/broker.sock')
                os.killpg(parent_proc.pid, signal.SIGTERM)
                parent_proc.communicate(timeout=15)
                parent_proc = None
            finally:
                if parent_proc is not None and parent_proc.poll() is None:
                    launcher.stop_process_groups([parent_proc], timeout=5)
                if parent_proc is not None:
                    for stream in (parent_proc.stdout, parent_proc.stderr):
                        if stream:
                            stream.close()
                if ext_proc.poll() is None:
                    launcher.stop_process_groups([ext_proc], timeout=5)
                for stream in (ext_proc.stdout, ext_proc.stderr):
                    if stream:
                        stream.close()


if __name__ == '__main__':
    unittest.main()
