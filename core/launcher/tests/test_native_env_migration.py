import fcntl
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import stat
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('migration', SOURCE / 'core/launcher/migrate-native-env.py')
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)
launcher = migration.launcher


class NativeMigrationTests(unittest.TestCase):
    def fixture(self, root):
        launcher.native_profiles(root, create=True)
        (root / 'config').mkdir()
        source = root / 'config/.env'
        source.write_text('NATIVE_KEY="synthetic $key # literal"\nBERNARD_CLAUDE_EXECUTABLE="' + os.path.realpath('/bin/sh') + '"\nHTTPS_PROXY=http://shared.invalid\nBERNARD_API_KEY=pi-only\n')
        source.chmod(0o600)
        return source, [('codex', 'NATIVE_KEY'), ('claude', 'BERNARD_CLAUDE_EXECUTABLE')]

    def test_stage_finish_idempotence_and_actual_python_node_consumers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            original = source.read_bytes()
            migration.migrate(root, keys)
            migration.migrate(root, keys)
            self.assertEqual(source.read_bytes(), original)
            profile = root / '.bernard/home/.codex'
            (profile / 'config.toml').write_text('[model_providers.synthetic]\nenv_key="NATIVE_KEY"\n')
            for kind in ('codex', 'claude'):
                self.assertEqual((root / '.bernard/home' / ('.codex' if kind == 'codex' else '.claude') / 'executor.env').stat().st_mode & 0o777, 0o600)
            migration.migrate(root, keys, finish=True)
            migration.migrate(root, keys, finish=True)
            values = launcher.read_env(source)
            self.assertEqual(set(values), {'HTTPS_PROXY', 'BERNARD_API_KEY'})
            env = launcher.native_environment(root, values, 'codex')
            self.assertEqual(env['NATIVE_KEY'], 'synthetic $key # literal')
            self.assertNotIn('HTTPS_PROXY', env)
            self.assertNotIn('NATIVE_KEY', launcher.environment(root, values))
            self.assertNotIn('NATIVE_KEY', launcher.native_environment(root, values, 'claude'))
            code = """import{nativeEnvironment}from'./core/agent/runtime/native-environment.mjs';
                const root=process.argv[1],a=nativeEnvironment(root,'codex',{NATIVE_KEY:'foreign',HOME:'/foreign'},{envKeys:['NATIVE_KEY']}),b=nativeEnvironment(root,'claude',{});
                if(a.NATIVE_KEY!=='synthetic $key # literal'||b.NATIVE_KEY!==undefined||!b.BERNARD_CLAUDE_EXECUTABLE||a.HTTPS_PROXY!==undefined||a.BERNARD_API_KEY!==undefined)throw Error('consumer_mismatch');"""
            subprocess.run(['node', '--input-type=module', '-e', code, str(root)], cwd=SOURCE, check=True)

    def test_conflicts_missing_source_and_partial_failure_preserve_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            original = source.read_bytes()
            target = root / '.bernard/home/.codex/executor.env'
            target.write_text('NATIVE_KEY=conflict\n')
            target.chmod(0o600)
            with self.assertRaisesRegex(ValueError, 'source_conflict'):
                migration.migrate(root, keys)
            self.assertFalse((root / '.bernard/home/.claude/executor.env').exists())
            target.unlink()
            with self.assertRaisesRegex(ValueError, 'source_missing'):
                migration.migrate(root, [('codex', 'MISSING_KEY')])
            write = migration.atomic_write
            def fail_second(filename, content, expected):
                if filename.parent.name == '.claude':
                    raise OSError('synthetic failure')
                write(filename, content, expected)
            with patch.object(migration, 'atomic_write', side_effect=fail_second), self.assertRaises(OSError):
                migration.migrate(root, keys)
            self.assertEqual(source.read_bytes(), original)
            self.assertEqual(list(root.rglob('.native-env-*')), [])
            migration.migrate(root, keys)  # Resume staged first target safely.

    def assert_consumers(self, root, expected):
        source = launcher.read_env(root / 'config/.env')
        self.assertEqual(launcher.native_environment(root, source, 'codex')['NATIVE_KEY'], expected)
        code = """import{nativeEnvironment}from'./core/agent/runtime/native-environment.mjs';
          const [root,expected]=process.argv.slice(1);
          const actual=nativeEnvironment(root,'codex',{NATIVE_KEY:'host-sentinel'},{envKeys:['NATIVE_KEY']});
          if(actual.NATIVE_KEY!==JSON.parse(expected))throw Error('consumer_mismatch');"""
        subprocess.run(['node', '--input-type=module', '-e', code, str(root), json.dumps(expected)], cwd=SOURCE, check=True)

    def test_python_node_grammar_stage_and_finish(self):
        for value in ['synthetic\\path', 'synthetic\\"quote', 'synthetic # $ literal', '', '\u2028', '\u2029', '\u0085']:
            with self.subTest(value=ascii(value)), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                source, keys = self.fixture(root)
                source.write_text('export NATIVE_KEY=' + json.dumps(value) + '\nHTTPS_PROXY=http://shared.invalid\n')
                keys = [('codex', 'NATIVE_KEY')]
                (root / '.bernard/home/.codex/config.toml').write_text('[model_providers.synthetic]\nenv_key="NATIVE_KEY"\n')
                migration.migrate(root, keys)
                self.assert_consumers(root, value)
                migration.migrate(root, keys, finish=True)
                self.assert_consumers(root, value)
                migration.migrate(root, keys, finish=True)
                self.assertNotIn('NATIVE_KEY', launcher.read_env(source))
                target = root / '.bernard/home/.codex/executor.env'
                if value in ['\u2028', '\u2029', '\u0085']:
                    self.assertNotIn(value.encode(), target.read_bytes())

    def test_bom_physical_lines_export_and_repeated_finish(self):
        for header in ['\ufeffNATIVE_KEY=synthetic\n', '\ufeffexport NATIVE_KEY=synthetic\r\n',
                       '\ufeff# header\nNATIVE_KEY=synthetic\n', '\ufeff# header\rexport NATIVE_KEY=synthetic\r']:
            with self.subTest(header=ascii(header)), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                source, _ = self.fixture(root)
                source.write_text(header + 'SHARED=keep\n')
                keys = [('codex', 'NATIVE_KEY')]
                migration.migrate(root, keys, finish=True)
                migration.migrate(root, keys, finish=True)
                self.assertEqual(launcher.read_env(source), {'SHARED': 'keep'})

    def test_invalid_serialization_is_rejected_before_any_target_write_and_can_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            original = source.read_bytes()
            with patch.object(migration.json, 'dumps', return_value='"unterminated'), self.assertRaises(ValueError):
                migration.migrate(root, keys)
            self.assertFalse((root / '.bernard/home/.codex/executor.env').exists())
            self.assertFalse((root / '.bernard/home/.claude/executor.env').exists())
            self.assertEqual(source.read_bytes(), original)
            migration.migrate(root, keys)
            migration.migrate(root, keys)

    def test_target_file_and_ancestry_durable_before_source_replace(self):
        for staged in [False, True]:
            with self.subTest(staged=staged), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                source, keys = self.fixture(root)
                if staged:
                    migration.migrate(root, keys)
                events = []
                sync, replace, fsync = migration.sync_directory, migration.os.replace, migration.os.fsync
                def observed_sync(directory):
                    sync(directory)
                    events.append(('directory', directory))
                def observed_replace(old, new):
                    events.append(('replace', new))
                    replace(old, new)
                def observed_fsync(descriptor):
                    fsync(descriptor)
                    info = os.fstat(descriptor)
                    if stat.S_ISREG(info.st_mode):
                        events.append(('file', info.st_ino))
                with patch.object(migration, 'sync_directory', side_effect=observed_sync), patch.object(migration.os, 'replace', side_effect=observed_replace), patch.object(migration.os, 'fsync', side_effect=observed_fsync):
                    migration.migrate(root, keys, finish=True)
                cutover = events.index(('replace', source))
                for kind in ['.codex', '.claude']:
                    target = root / '.bernard/home' / kind / 'executor.env'
                    self.assertIn(('file', target.stat().st_ino), events[:cutover])
                    self.assertIn(('directory', target.parent), events[:cutover])
                for directory in [root / '.bernard/home', root / '.bernard', root]:
                    self.assertIn(('directory', directory), events[:cutover])
                self.assertIn(('directory', source.parent), events[cutover + 1:])
                self.assertNotIn('NATIVE_KEY', launcher.read_env(source))

    def test_fsync_failures_never_report_success_and_retry_durably(self):
        for point in ['target-file', 'existing-target-file', 'target-directory', 'ancestor', 'second-target', 'source-directory']:
            with self.subTest(point=point), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                source, keys = self.fixture(root)
                original = source.read_bytes()
                if point == 'existing-target-file':
                    migration.migrate(root, keys)
                target = root / '.bernard/home/.codex/executor.env'
                sync, fsync = migration.sync_directory, migration.os.fsync
                def failing_sync(directory):
                    failures = {'target-directory': root / '.bernard/home/.codex', 'ancestor': root / '.bernard/home',
                                'second-target': root / '.bernard/home/.claude', 'source-directory': source.parent}
                    if failures.get(point) == directory:
                        raise OSError('synthetic directory sync failure')
                    sync(directory)
                def failing_fsync(descriptor):
                    if point == 'target-file' and stat.S_ISREG(os.fstat(descriptor).st_mode):
                        raise OSError('synthetic file sync failure')
                    if point == 'existing-target-file' and os.fstat(descriptor).st_ino == target.stat().st_ino:
                        raise OSError('synthetic existing target sync failure')
                    fsync(descriptor)
                with patch.object(migration, 'sync_directory', side_effect=failing_sync), patch.object(migration.os, 'fsync', side_effect=failing_fsync), self.assertRaises(OSError):
                    migration.migrate(root, keys, finish=True)
                if point != 'source-directory':
                    self.assertEqual(source.read_bytes(), original)
                else:
                    self.assertNotIn('NATIVE_KEY', launcher.read_env(source))
                    self.assertEqual(launcher.native_executor_values(root, 'codex')['NATIVE_KEY'], 'synthetic $key # literal')
                self.assertEqual(list(root.rglob('.native-env-*')), [])
                migration.migrate(root, keys, finish=True)
                migration.migrate(root, keys, finish=True)

    def test_missing_profile_directory_does_not_create_or_remove_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            original = source.read_bytes()
            home = root / '.bernard/home/.codex'
            (home / 'config.toml').unlink()
            home.rmdir()
            with self.assertRaises(FileNotFoundError):
                migration.migrate(root, keys, finish=True)
            self.assertEqual(source.read_bytes(), original)
            self.assertFalse(home.exists())

    def test_source_snapshot_is_taken_after_acquiring_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            flock = migration.fcntl.flock
            changed = False
            def edit_on_lock(descriptor, flags):
                nonlocal changed
                flock(descriptor, flags)
                if not changed:
                    changed = True
                    source.write_text(source.read_text().replace('synthetic $key # literal', 'synthetic new'))
            with patch.object(migration.fcntl, 'flock', side_effect=edit_on_lock):
                migration.migrate(root, keys)
            self.assertEqual(launcher.native_executor_values(root, 'codex')['NATIVE_KEY'], 'synthetic new')

    def test_source_edits_during_preflight_writes_and_readback_reject_success(self):
        for finish in [False, True]:
            for point in ['preflight', 'first-write', 'second-write', 'readback', 'before-cutover', 'before-stage-return']:
                if point == 'before-cutover' and not finish or point == 'before-stage-return' and finish:
                    continue
                with self.subTest(finish=finish, point=point), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp).resolve()
                    source, keys = self.fixture(root)
                    changed = source.read_text().replace('synthetic $key # literal', 'synthetic edited')
                    read, write, verify = launcher.native_executor_values, migration.atomic_write, migration.verify_source
                    counts = {'read': 0, 'write': 0, 'verify': 0}
                    def observed_read(base, kind):
                        result = read(base, kind)
                        if kind == 'codex':
                            counts['read'] += 1
                            if point == 'preflight' and counts['read'] == 1 or point == 'readback' and counts['read'] == 2:
                                source.write_text(changed)
                        return result
                    def observed_write(filename, content, expected):
                        if filename == source and point == 'before-cutover':
                            source.write_text(changed)
                        result = write(filename, content, expected)
                        if filename != source:
                            counts['write'] += 1
                            if point == 'first-write' and counts['write'] == 1 or point == 'second-write' and counts['write'] == 2:
                                source.write_text(changed)
                        return result
                    def observed_verify(base, filename, expected):
                        verify(base, filename, expected)
                        counts['verify'] += 1
                        if point == 'before-stage-return' and counts['verify'] == 6:
                            source.write_text(changed)
                    with patch.object(launcher, 'native_executor_values', side_effect=observed_read), patch.object(migration, 'atomic_write', side_effect=observed_write), patch.object(migration, 'verify_source', side_effect=observed_verify), self.assertRaisesRegex(ValueError, 'changed_during'):
                        migration.migrate(root, keys, finish=finish)
                    self.assertEqual(source.read_text(), changed)
    def test_live_instance_blocks_finish_but_allows_stage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            original = source.read_bytes()
            with (root / '.bernard/launcher.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                migration.migrate(root, keys)
                with self.assertRaisesRegex(ValueError, 'stopped_instance'):
                    migration.migrate(root, keys, finish=True)
            self.assertEqual(source.read_bytes(), original)

    def test_shared_pi_mcp_reference_is_preserved_and_cannot_be_migrated(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            (root / 'config/mcp.json').write_text('{"mcpServers":{"shared":{"env":{"TOKEN":"${NATIVE_KEY}"}}}}')
            (root / '.bernard/home/.codex/config.toml').write_text('[model_providers.synthetic]\nenv_key="NATIVE_KEY"\n')
            values = launcher.read_env(source)
            self.assertEqual(launcher.environment(root, values)['NATIVE_KEY'], values['NATIVE_KEY'])
            with self.assertRaisesRegex(ValueError, 'key_shared'):
                migration.migrate(root, keys)
            self.assertFalse((root / '.bernard/home/.codex/executor.env').exists())

    def test_links_permissions_controls_and_concurrent_source_edit_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, keys = self.fixture(root)
            for key in ('HOME', 'CODEX_HOME', 'NODE_OPTIONS', 'HTTPS_PROXY', 'BERNARD_API_KEY'):
                with self.assertRaisesRegex(ValueError, 'key_invalid'):
                    migration.migrate(root, [('codex', key)])
            target = root / '.bernard/home/.codex/executor.env'
            target.symlink_to(source)
            with self.assertRaisesRegex(ValueError, 'private'):
                migration.migrate(root, keys)
            target.unlink()
            target.write_text('NATIVE_KEY=synthetic\n')
            target.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'private'):
                migration.migrate(root, keys)
            target.unlink()
            source.write_text('edited=true\n')
            with self.assertRaisesRegex(ValueError, 'changed_during'):
                migration.atomic_write(source, 'replacement=true\n', 'old=true\n')
            self.assertEqual(source.read_text(), 'edited=true\n')
            self.assertEqual(list(root.rglob('.native-env-*')), [])
