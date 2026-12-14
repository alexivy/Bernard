import contextlib
import fcntl
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('im_launcher', SOURCE / 'core/launcher/main.py')
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)
spec = importlib.util.spec_from_file_location('pairing', SOURCE / 'core/launcher/im-pairing.py')
pairing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pairing)


class IMSetupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / 'runtime'
        self.root.mkdir()
        self.source = self.base / 'source'
        for directory in ('core/config', 'core/launcher', '.build/bin'):
            (self.source / directory).mkdir(parents=True)
        shutil.copy2(SOURCE / 'core/config/im-platforms.json', self.source / 'core/config/im-platforms.json')
        shutil.copy2(SOURCE / 'core/launcher/im-pairing.py', self.source / 'core/launcher/im-pairing.py')
        (self.source / '.build/bin/pi-connect').write_text('synthetic executable')
        with contextlib.redirect_stdout(io.StringIO()):
            launcher.initialize(self.root)
        self.original = (self.root / 'config/.env').read_text()
        self.calls = []

    def subprocess_run(self, command, **kwargs):
        self.calls.append(command)
        if '--config' in command and 'setup' in command:
            config_path = Path(command[command.index('--config') + 1])
            config_path.write_text(
                config_path.read_text(encoding='utf-8')
                + launcher.platform_toml(self.platform, self.options),
                encoding='utf-8',
            )
        return subprocess.CompletedProcess(command, 0)

    def backend(self, command, **kwargs):
        self.pair_env = kwargs['env']
        self.config = Path(command[-1]).read_text()
        metadata = {**self.pair_env, 'CC_HOOK_EVENT':'message.received', 'CC_HOOK_PLATFORM':self.platform,
                    'CC_HOOK_USER_ID':'synthetic-owner', 'CC_HOOK_SESSION_KEY':self.platform+':synthetic-chat',
                    'CC_HOOK_CONTENT':self.pair_env['BERNARD_PAIR_CODE']}
        self.assertTrue(pairing.record_pairing(metadata))
        return type('FinishedBackend', (), {'poll': lambda _self: 0})()

    def invoke(self, platform, answers, options=None):
        self.platform = platform
        self.options = options or {'app_id':'synthetic-app', 'app_secret':'synthetic-secret'}
        values = launcher.read_env(self.root / 'config/.env')
        with patch('builtins.input', side_effect=answers), patch.object(launcher.subprocess, 'run', side_effect=self.subprocess_run), \
             patch.object(launcher.subprocess, 'Popen', side_effect=self.backend), contextlib.redirect_stdout(io.StringIO()):
            launcher.setup_im(self.root, values, platform, self.source)

    def test_qr_and_code_binding_moves_im_to_env_tail_without_changing_models(self):
        self.invoke('feishu', ['', ''])
        values = launcher.read_env(self.root / 'config/.env')
        self.assertEqual(values['BERNARD_FEISHU_APP_SECRET'], 'synthetic-secret')
        self.assertEqual(values['BERNARD_FEISHU_OWNER_OPEN_ID'], 'synthetic-owner')
        self.assertEqual(values['BERNARD_FEISHU_ROUTE'], 'feishu:synthetic-chat')
        self.assertEqual(values['BERNARD_FEISHU_ENABLED'], 'true')
        original_models = {k:v for k,v in self._original_values().items() if '_FEISHU_' not in k and not any(k.startswith(launcher.im_prefix(n)) for n in launcher.im_catalog(self.source))}
        self.assertEqual({k:values[k] for k in original_models}, original_models)
        text = (self.root / 'config/.env').read_text()
        tail = text[text.index('# BEGIN BERNARD IM'):]
        for key in values:
            if any(key.startswith(launcher.im_prefix(n)) for n in launcher.im_catalog(self.source)):
                self.assertIn(key+'=', tail)
        self.assertTrue(text.rstrip().endswith('# END BERNARD IM'))
        self.assertLess(text.index('BERNARD_MAX_ACTIVE_BRANCHES='), text.index('# BEGIN BERNARD IM'))
        self.assertEqual((self.root / 'config/.env').stat().st_mode & 0o777, 0o600)
        self.assertIn('message.received', self.config)
        self.assertIn('im-pairing.py', self.config)

    def _original_values(self):
        filename = self.base / 'original.env'
        filename.write_text(self.original)
        return launcher.read_env(filename)

    def test_token_channel_preserves_existing_feishu_and_runtime_routes(self):
        self.invoke('feishu', ['', ''])
        with patch.object(launcher.getpass, 'getpass', return_value='synthetic-token'):
            self.invoke('telegram', [''])
        values = launcher.read_env(self.root / 'config/.env')
        channels = launcher.channel_configs(values, self.source)
        self.assertEqual([c['type'] for c in channels], ['feishu','telegram'])
        self.assertEqual(channels[1]['route'], 'telegram:synthetic-chat')
        self.assertEqual(channels[1]['options']['allow_from'], 'synthetic-owner')
        self.assertEqual(channels[0]['options']['app_secret'], 'synthetic-secret')

    def test_pairing_requires_secret_code_and_trusted_metadata(self):
        result = self.root / 'pair.json'
        env = {'BERNARD_PAIR_CODE':'synthetic-code', 'BERNARD_PAIR_PLATFORM':'telegram', 'BERNARD_PAIR_RESULT':str(result),
               'CC_HOOK_EVENT':'message.received','CC_HOOK_CONTENT':'你好','CC_HOOK_PLATFORM':'telegram',
               'CC_HOOK_USER_ID':'owner','CC_HOOK_SESSION_KEY':'telegram:chat'}
        self.assertFalse(pairing.record_pairing(env))
        self.assertFalse(pairing.record_pairing({**env,'CC_HOOK_CONTENT':'synthetic-code','CC_HOOK_PLATFORM':'slack'}))
        self.assertFalse(pairing.record_pairing({**env,'CC_HOOK_CONTENT':'synthetic-code','CC_HOOK_USER_ID':'*'}))
        self.assertTrue(pairing.record_pairing({**env,'CC_HOOK_CONTENT':'synthetic-code'}))
        self.assertFalse(pairing.record_pairing({**env,'CC_HOOK_CONTENT':'synthetic-code','CC_HOOK_USER_ID':'another'}))
        self.assertEqual(json.loads(result.read_text())['owner'],'owner')

    def test_failed_connection_preserves_env_and_pending_credentials_for_retry(self):
        def failed_backend(command, **kwargs):
            return type('ExitedBackend', (), {'poll': lambda _self: 1})()
        self.platform = 'telegram'
        with patch('builtins.input', return_value=''), patch.object(launcher.getpass, 'getpass', return_value='synthetic-token'), \
             patch.object(launcher.subprocess, 'Popen', side_effect=failed_backend), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(ValueError, '凭据已保留'):
                launcher.setup_im(self.root, {}, 'telegram', self.source)
        self.assertEqual((self.root / 'config/.env').read_text(), self.original)
        pending = self.root / '.bernard/im-pending/telegram.json'
        self.assertEqual(json.loads(pending.read_text())['options']['token'], 'synthetic-token')
        self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
        self.invoke('telegram', [''])
        self.assertEqual(launcher.read_env(self.root / 'config/.env')['BERNARD_IM_TELEGRAM_ENABLED'], 'true')

    def test_active_instance_prevents_setup_before_external_calls(self):
        state = self.root / '.bernard'
        state.mkdir(exist_ok=True)
        with (state / 'launcher.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(launcher.subprocess, 'run') as run:
                with self.assertRaisesRegex(ValueError, '先停止'):
                    launcher.setup_im(self.root, {}, 'feishu', self.source)
                run.assert_not_called()

    def test_disable_one_channel_preserves_other_channel_and_credentials(self):
        self.invoke('feishu', ['', ''])
        with patch.object(launcher.getpass, 'getpass', return_value='synthetic-token'):
            self.invoke('telegram', [''])
        with contextlib.redirect_stdout(io.StringIO()):
            launcher.setup_im(self.root, {}, '-feishu', self.source)
        values = launcher.read_env(self.root / 'config/.env')
        self.assertEqual(values['BERNARD_FEISHU_APP_SECRET'], 'synthetic-secret')
        self.assertEqual([item['type'] for item in launcher.channel_configs(values, self.source)], ['telegram'])

    def test_env_concurrent_edit_is_not_overwritten(self):
        current = self.original + '\n# edited by user\n'
        (self.root / 'config/.env').write_text(current)
        with self.assertRaisesRegex(ValueError, '已被修改'):
            launcher.write_im_env(self.root, {'BERNARD_TELEGRAM_ENABLED':'true'}, self.original, self.source)
        self.assertEqual((self.root / 'config/.env').read_text(), current)

    def test_all_catalog_channels_generate_exact_bound_routes(self):
        for name, meta in launcher.im_catalog(self.source).items():
            prefix = launcher.im_prefix(name)
            values = {prefix+'ENABLED':'true', prefix+'ROUTE':name+':synthetic', launcher.im_owner_key(name):'owner'}
            values.update({prefix+key.upper():'synthetic-value' for key in meta['required']})
            channel = launcher.channel_configs(values, self.source)[0]
            self.assertEqual(channel['route'], name+':synthetic')
            self.assertEqual(channel['options']['allow_from'],'owner')
            self.assertIn('[[projects.platforms]]', launcher.platform_toml(name, channel['options']))
            with self.assertRaises(ValueError):
                launcher.channel_configs({**values,prefix+'ROUTE':'other:spoofed'}, self.source)


if __name__ == '__main__':
    unittest.main()
