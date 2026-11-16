"""Exercise the real shell/Python entry points with offline package-manager stubs."""
import json
import hashlib
import io
import tarfile
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[3]
STUB = '''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
name = Path(sys.argv[0]).name
with open(os.environ['TEST_COMMAND_LOG'], 'a') as output:
    output.write(json.dumps({'tool': name, 'args': sys.argv[1:], 'cwd': os.getcwd(), 'proxy': os.environ.get('GOPROXY'),
        'env': {key: os.environ[key] for key in ('HOME', 'TMPDIR', 'GOCACHE', 'GOMODCACHE', 'GOPATH', 'npm_config_cache')}}) + '\\n')
if os.environ.get('TEST_FAIL_TOOL') == name or os.environ.get('TEST_FAIL_COMMAND') == name + ':' + ' '.join(sys.argv[1:2]) or os.environ.get('TEST_FAIL_ARGS') == name + ':' + ' '.join(sys.argv[1:]):
    sys.exit(7)
if sys.argv[1:2] in (['ci'], ['install']):
    Path('node_modules').mkdir(exist_ok=True)
if name == 'pnpm' and sys.argv[1:] == ['exec', 'vite', 'build']:
    Path('dist').mkdir(exist_ok=True)
    Path('dist/index.html').write_text('synthetic web')
if name == 'npm' and sys.argv[1:] == ['run', 'build', '--workspace', 'connect/webchat']:
    target = Path('.build/webchat')
    target.mkdir(parents=True, exist_ok=True)
    (target / 'index.html').write_text('synthetic independent webchat')
if name == 'go' and sys.argv[1:2] == ['build']:
    target = Path(sys.argv[sys.argv.index('-o') + 1])
    target.write_text('synthetic connect')
    target.chmod(0o700)
'''


class BuildTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()
        self.source = self.base / 'source with spaces'
        (self.source / 'core/launcher').mkdir(parents=True)
        (self.source / 'package.json').write_text(json.dumps({'workspaces': ['core/agent', 'core/bernard-mem', 'connect/webchat']}))
        (self.source / 'core/bernard-mem').mkdir(parents=True)
        (self.source / 'core/bernard-mem/package.json').write_text(json.dumps({'name': '@bernard/mem'}))
        (self.source / 'core/config').mkdir(parents=True)
        downloads = self.source / '.build/downloads'
        downloads.mkdir(parents=True)
        archive = downloads / 'pi-connect-fixture.tar.gz'
        with tarfile.open(archive, 'w:gz') as package:
            payload = b'{}'
            item = tarfile.TarInfo('upstream/web/package.json')
            item.size = len(payload)
            package.addfile(item, io.BytesIO(payload))
        (self.source / 'core/config/pi-connect.json').write_text(json.dumps({
            'commit': 'fixture', 'archive': 'https://invalid.example/never-used',
            'sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}))
        for name in ('install.sh', 'start.sh', 'core/launcher/main.py', 'core/launcher/im-config.go'):
            shutil.copy2(SOURCE / name, self.source / name)
        self.tools = self.base / 'tools'
        self.tools.mkdir()
        for name in ('npm', 'go', 'pnpm'):
            command = self.tools / name
            command.write_text(STUB)
            command.chmod(0o700)
        self.log = self.base / 'commands.jsonl'
        self.env = {**os.environ, 'PATH': str(self.tools) + os.pathsep + os.environ['PATH'],
                    'TEST_COMMAND_LOG': str(self.log), 'PYTHONDONTWRITEBYTECODE': '1'}

    def run_entry(self, command, cwd, **extra):
        return subprocess.run([str(self.source / command[0]), *command[1:]], cwd=cwd,
                              env={**self.env, **extra}, capture_output=True, text=True)

    def test_install_and_build_from_two_empty_callers_share_source_only(self):
        callers = [self.base / name for name in ('instance one', 'instance two')]
        for caller in callers:
            caller.mkdir()
        result = self.run_entry(['install.sh'], callers[0])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Bernard 安装和构建完成。', result.stdout)
        self.assertIn('正在构建 Bernard Webchat。', result.stdout)
        self.assertIn(str(self.source / 'start.sh'), result.stdout)
        self.assertNotIn(str(self.source / '.build/bin/pi-connect'), result.stdout)
        self.assertTrue((self.source / '.build/bin/pi-connect').is_file(), 'one-click install must leave a ready-to-run binary')
        self.assertTrue((self.source / '.build/dependencies/pi-connect-fixture/web/dist/index.html').is_file())
        self.assertEqual((self.source / '.build/webchat/index.html').read_text(), 'synthetic independent webchat')
        for caller in callers[1:]:
            result = self.run_entry(['install.sh'], caller)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(list(caller.iterdir()), [])
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual([call['tool'] for call in calls], ['npm', 'npm', 'go', 'pnpm', 'npm', 'pnpm', 'pnpm', 'go', 'go'] * 2)
        self.assertEqual(calls[0]['args'], ['ci'])
        self.assertEqual(calls[1]['args'], ['run', 'build:memory'])
        self.assertEqual(calls[2]['args'], ['mod', 'download'])
        self.assertIn('--frozen-lockfile', calls[3]['args'])
        self.assertIn('--ignore-scripts', calls[3]['args'])
        for call in calls:
            self.assertTrue(Path(call['cwd']).is_relative_to(self.source))
            for value in call['env'].values():
                self.assertTrue(Path(value).is_relative_to(self.source / '.build'))
        self.assertTrue((self.source / 'node_modules').is_dir())
        self.assertTrue((self.source / '.build/dependencies/pi-connect-fixture/web/node_modules').is_dir())
        self.assertTrue((self.source / '.build/dependencies/pi-connect-fixture/web/dist/index.html').is_file())
        self.assertEqual((self.source / '.build/bin/pi-connect').read_text(), 'synthetic connect')
        self.assertFalse((self.source / '.bernard').exists())
        self.assertFalse((self.source / 'Bernard').exists())

    def test_install_stops_on_failure_and_does_not_claim_success(self):
        result = self.run_entry(['install.sh'], self.base, TEST_FAIL_TOOL='go')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Bernard 安装失败', result.stderr)
        self.assertNotIn('安装和构建完成', result.stdout)
        self.assertEqual([json.loads(line)['tool'] for line in self.log.read_text().splitlines()], ['npm', 'npm', 'go'])

    def test_failed_build_keeps_previous_binary(self):
        result = self.run_entry(['install.sh'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        binary = self.source / '.build/bin/pi-connect'
        binary.write_text('previous build')
        result = self.run_entry(['install.sh'], self.base, TEST_FAIL_COMMAND='go:build')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(binary.read_text(), 'previous build')

    def test_one_click_install_reports_build_failure_and_preserves_binary(self):
        result = self.run_entry(['install.sh'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        binary = self.source / '.build/bin/pi-connect'
        previous = binary.read_bytes()
        result = self.run_entry(['install.sh'], self.base, TEST_FAIL_COMMAND='go:build')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('安装和构建完成', result.stdout)
        self.assertEqual(binary.read_bytes(), previous)

    def test_webchat_build_failure_stops_install_before_replacing_connect(self):
        result = self.run_entry(['install.sh'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        binary = self.source / '.build/bin/pi-connect'
        binary.write_text('previous connect build')
        result = self.run_entry(['install.sh'], self.base, TEST_FAIL_ARGS='npm:run build --workspace connect/webchat')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('安装和构建完成', result.stdout)
        self.assertEqual(binary.read_text(), 'previous connect build')

    def test_build_flag_is_not_exposed(self):
        result = self.run_entry(['start.sh', '--build'], self.base)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unrecognized arguments', result.stderr)
        self.assertFalse(self.log.exists())

    def test_install_help_only_lists_installation_options(self):
        result = self.run_entry(['install.sh', '--help'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('usage: install.sh', result.stdout)
        self.assertIn('--clean-only', result.stdout)
        self.assertNotIn('--init', result.stdout)
        self.assertNotIn('--setup-im', result.stdout)
        self.assertFalse(self.log.exists())

    def test_parallel_install_cannot_modify_locked_source(self):
        state = self.source / '.build'
        state.mkdir(exist_ok=True)
        with (state / 'build.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.run_entry(['install.sh'], self.base)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.log.exists())

    def test_clean_reinstalls_source_artifacts_but_preserves_runtime_and_archives(self):
        caller = self.base / 'runtime'
        caller.mkdir()
        result = self.run_entry(['install.sh'], caller)
        self.assertEqual(result.returncode, 0, result.stderr)
        protected = {}
        for base in (caller, self.source):
            for rel in ('.env', 'config/.env', 'config/agents.json', 'config/skills/example/SKILL.md', '.bernard/agent/tasks.sqlite', 'Bernard/USER.md'):
                filename = base / rel
                filename.parent.mkdir(parents=True, exist_ok=True)
                filename.write_bytes(b'synthetic user-owned data')
                protected[filename] = filename.read_bytes()
        stale = [self.source / rel for rel in ('node_modules/stale', 'core/agent/node_modules/stale',
                 'connect/webchat/node_modules/stale', '.build/bin/obsolete', '.build/webchat/stale')]
        for filename in stale:
            filename.parent.mkdir(parents=True, exist_ok=True)
            filename.write_text('stale artifact')
        cache = self.source / '.build/cache/go-mod/read-only'
        cache.mkdir(parents=True)
        (cache / 'module.go').write_text('synthetic module')
        (cache / 'module.go').chmod(0o444)
        cache.chmod(0o555)
        upstream = self.source / '.build/dependencies/pi-connect-fixture/web/package.json'
        upstream.write_text('damaged source')
        lock = self.source / '.build/build.lock'
        inode = lock.stat().st_ino
        result = self.run_entry(['install.sh', '--clean'], caller, GOPROXY='https://goproxy.cn')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.source / '.build/bin/pi-connect').is_file())
        self.assertTrue((self.source / '.build/webchat/index.html').is_file())
        self.assertEqual(upstream.read_text(), '{}')
        self.assertEqual(lock.stat().st_ino, inode, 'must not unlink the held lock')
        self.assertFalse(cache.exists())
        self.assertTrue((self.source / '.build/downloads/pi-connect-fixture.tar.gz').is_file())
        for filename in stale:
            self.assertFalse(filename.exists(), filename)
        for filename, content in protected.items():
            self.assertEqual(filename.read_bytes(), content)
        go_calls = [json.loads(line) for line in self.log.read_text().splitlines() if json.loads(line)['tool'] == 'go']
        self.assertTrue(all(call['proxy'] == 'https://goproxy.cn' for call in go_calls[-2:]))

    def test_clean_requires_install_and_cannot_bypass_lock(self):
        result = self.run_entry(['start.sh', '--clean'], self.base)
        self.assertNotEqual(result.returncode, 0)
        sentinel = self.source / 'node_modules/stale'
        sentinel.parent.mkdir()
        sentinel.write_text('keep while locked')
        with (self.source / '.build/build.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for flag in ('--clean', '--clean-only'):
                result = self.run_entry(['install.sh', flag], self.base)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(sentinel.read_text(), 'keep while locked')
        self.assertFalse(self.log.exists())
        result = self.run_entry(['install.sh', '--clean-only'], sentinel.parent)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(sentinel.read_text(), 'keep while locked')

    def test_clean_only_removes_artifacts_without_running_package_managers(self):
        result = self.run_entry(['install.sh'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        previous_calls = self.log.read_bytes()
        caller = self.base / 'runtime-only-clean'
        caller.mkdir()
        config = caller / '.env'
        config.write_text('synthetic user configuration')
        result = self.run_entry(['install.sh', '--clean-only'], caller)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('未下载、安装或构建', result.stdout)
        self.assertEqual(self.log.read_bytes(), previous_calls)
        for rel in ('node_modules', 'connect/webchat/node_modules', '.build/dependencies', '.build/bin', '.build/cache', '.build/webchat'):
            self.assertFalse((self.source / rel).exists(), rel)
        self.assertTrue((self.source / '.build/downloads/pi-connect-fixture.tar.gz').is_file())
        self.assertEqual(config.read_text(), 'synthetic user configuration')

    def test_clean_only_needs_no_toolchain_and_rejects_conflicting_modes(self):
        minimal = self.base / 'minimal-tools'
        minimal.mkdir()
        for name in ('python3', 'dirname'):
            (minimal / name).symlink_to(shutil.which(name))
        result = self.run_entry(['install.sh', '--clean-only'], self.base, PATH=str(minimal))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.log.exists())
        result = self.run_entry(['install.sh', '--clean-only', '--clean'], self.base)
        self.assertNotEqual(result.returncode, 0)

    def test_build_rejects_modified_or_added_upstream_sources(self):
        result = self.run_entry(['install.sh'], self.base)
        self.assertEqual(result.returncode, 0, result.stderr)
        upstream = self.source / '.build/dependencies/pi-connect-fixture'
        (upstream / 'injected.go').write_text('package injection')
        result = self.run_entry(['install.sh'], self.base)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('额外文件', result.stderr)
        (upstream / 'web/package.json').write_text('changed')
        result = self.run_entry(['install.sh'], self.base)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('文件被修改', result.stderr)


if __name__ == '__main__':
    unittest.main()
