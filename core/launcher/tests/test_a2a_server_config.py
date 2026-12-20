import json
import tempfile
import unittest
from pathlib import Path
import importlib.util

LAUNCHER_PATH = Path(__file__).resolve().parents[1] / 'main.py'
spec = importlib.util.spec_from_file_location('bernard_launcher_main', LAUNCHER_PATH)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class TestA2AServerConfig(unittest.TestCase):
    def test_missing_file_defaults_disabled(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            cfg = launcher.a2a_server_config(root)
            self.assertFalse(cfg['enabled'])
            self.assertEqual(cfg['host'], '127.0.0.1')
            self.assertEqual(cfg['port'], 9845)
            self.assertEqual(cfg['peers'], [])

    def test_enabled_requires_peers_and_valid_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'config').mkdir(parents=True)
            cfg_file = root / 'config/a2a-server.json'

            cfg_file.write_text(json.dumps({'enabled': True, 'peers': []}), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, '至少需要配置 1 个 peer'):
                launcher.a2a_server_config(root)

            cfg_file.write_text(json.dumps({
                'enabled': True,
                'peers': [{'id': 'agent-a', 'token': 'short'}],
            }), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, '至少 16 位'):
                launcher.a2a_server_config(root)

            cfg_file.write_text(json.dumps({
                'enabled': True,
                'host': '127.0.0.1',
                'port': 9855,
                'sync_wait_ms': 15000,
                'peers': [
                    {'id': 'agent-a', 'name': 'Agent A', 'token': 'inline-secret-token-0123456789'},
                    {'id': 'agent-b', 'name': 'Agent B', 'token_env': 'BERNARD_A2A_PEER_B'},
                ],
            }), encoding='utf-8')
            parsed = launcher.a2a_server_config(root, {'BERNARD_A2A_PEER_B': 'env-secret-token-0123456789'})
            self.assertTrue(parsed['enabled'])
            self.assertEqual(parsed['port'], 9855)
            self.assertEqual(len(parsed['peers']), 2)
            self.assertEqual(parsed['peers'][0]['token'], 'inline-secret-token-0123456789')
            self.assertEqual(parsed['peers'][1]['token'], 'env-secret-token-0123456789')


if __name__ == '__main__':
    unittest.main()
