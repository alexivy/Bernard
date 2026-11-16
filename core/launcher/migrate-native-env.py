"""Explicit, value-silent migration. Stage is safe with old code; finish requires a stopped instance."""
import argparse
import contextlib
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import tempfile

spec = importlib.util.spec_from_file_location('launcher', Path(__file__).with_name('main.py'))
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


def read_text(filename):
    # Keep physical newline bytes in the snapshot and retained source, including CRLF/CR.
    return filename.read_bytes().decode('utf-8')


def sync_directory(directory):
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def persist_file(filename, root):
    # Also sync existing targets and their ancestry: profiles may have just been initialized.
    with filename.open('rb') as source:
        os.fsync(source.fileno())
    directory = filename.parent
    while True:
        sync_directory(directory)
        if directory == root:
            break
        directory = directory.parent


def verify_source(root, source, expected):
    launcher.native_env_file(root)
    if read_text(source) != expected:
        raise ValueError('native_env_changed_during_migration')


def atomic_write(filename, content, expected):
    # Originals stay only in memory. Temporary files never have public permissions.
    descriptor, temporary = tempfile.mkstemp(prefix='.native-env-', dir=filename.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        if expected is None:
            os.link(temporary, filename)  # Exclusive creation, no concurrent target overwrite.
        else:
            if filename.is_symlink() or read_text(filename) != expected:
                raise ValueError('native_env_changed_during_migration')
            os.replace(temporary, filename)
    finally:
        Path(temporary).unlink(missing_ok=True)
    sync_directory(filename.parent)


def migrate(root, selections, finish=False):
    root = root.resolve(strict=True)
    launcher.native_profiles(root)
    source = launcher.native_env_file(root)
    shared_mcp = launcher.local(root, 'config', 'mcp.json')
    shared_keys = set(re.findall(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}', shared_mcp.read_text(encoding='utf-8'))) if shared_mcp.is_file() else set()
    by_kind = {}
    for executor, key in selections:
        if executor not in ('codex', 'claude') or not launcher.valid_native_env_key(key, executor):
            raise ValueError('native_migration_key_invalid')
        if key in shared_keys:
            raise ValueError('native_migration_key_shared:' + key)
        if any(key in names for names in by_kind.values()):
            raise ValueError('native_migration_key_duplicated')
        by_kind.setdefault(executor, []).append(key)
    if not by_kind:
        raise ValueError('native_migration_keys_required')
    with contextlib.ExitStack() as stack:
        migration_lock = stack.enter_context((root / '.bernard/native-env-migration.lock').open('a'))
        fcntl.flock(migration_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if finish:
            runtime_lock = stack.enter_context((root / '.bernard/launcher.lock').open('a'))
            try:
                fcntl.flock(runtime_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError('native_migration_finish_requires_stopped_instance') from None
        original = read_text(source)
        values = launcher.parse_env(original)  # One snapshot, acquired under the migration lock.
        plans = []
        for executor, keys in by_kind.items():
            target = launcher.native_profiles(root)[executor] / 'executor.env'
            dedicated = launcher.native_executor_values(root, executor)
            before = read_text(target) if target.exists() else None
            content = before or ''
            proposed = dict(dedicated)
            for key in keys:
                if key not in values and key not in dedicated:
                    raise ValueError('native_migration_source_missing:' + key)
                if key in values and key in dedicated and values[key] != dedicated[key]:
                    raise ValueError('native_migration_source_conflict:' + key)
                if key not in dedicated:
                    content += ('\n' if content and not content.endswith(('\n', '\r')) else '') + key + '=' + json.dumps(values[key], ensure_ascii=True) + '\n'
                    proposed[key] = values[key]
            # Reject an unreadable candidate before it can leave a broken target behind.
            if launcher.parse_env(content) != proposed:
                raise ValueError('native_migration_candidate_invalid')
            plans.append((executor, target, before, content))
        # All conflicts are checked before the first write. A partial stage leaves .env intact.
        verify_source(root, source, original)
        for executor, target, before, content in plans:
            verify_source(root, source, original)
            if content != before:
                atomic_write(target, content, before)
            actual = launcher.native_executor_values(root, executor)
            for key in by_kind[executor]:
                if key not in actual or key in values and actual[key] != values[key]:
                    raise ValueError('native_migration_target_verification_failed:' + key)
            verify_source(root, source, original)
            persist_file(target, root)
        # Targets, including pre-existing files, must be durable before removing the old source.
        for executor, target, before, content in plans:
            launcher.native_executor_values(root, executor)
            if read_text(target) != content:
                raise ValueError('native_migration_target_changed')
        verify_source(root, source, original)
        if finish:
            keys = {key for names in by_kind.values() for key in names}
            retained = ''.join(line for index, line in enumerate(launcher.env_lines(original))
                               if not (match := re.match(r'\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=', line.removeprefix('\ufeff') if index == 0 else line)) or match[1] not in keys)
            if keys.intersection(launcher.parse_env(retained)):
                raise ValueError('native_migration_source_keys_retained')
            if retained != original:
                atomic_write(source, retained, original)
            persist_file(source, root)
            verify_source(root, source, retained)
            if keys.intersection(launcher.read_env(source)):
                raise ValueError('native_migration_source_keys_retained')
        else:
            verify_source(root, source, original)
        return {executor: names for executor, names in by_kind.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--key', action='append', required=True, help='explicit executor:KEY; no values')
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--stage', action='store_true')
    modes.add_argument('--finish', action='store_true')
    args = parser.parse_args()
    try:
        selections = [item.split(':', 1) for item in args.key]
        if any(len(item) != 2 for item in selections):
            raise ValueError('native_migration_key_invalid')
        result = migrate(args.root, selections, finish=args.finish)
    except (OSError, ValueError) as error:
        # Never print exception text originating from sensitive input parsers/filesystems.
        reason = str(error).split(':', 1)[0]
        if not re.fullmatch(r'native_(?:migration|env|executor_env)_[a-z_]+', reason):
            reason = 'native_env_migration_failed'
        parser.exit(1, reason + '; source retained unless final atomic cutover completed\n')
    print(json.dumps({'phase': 'finished' if args.finish else 'staged_source_retained', 'keys': result}))


if __name__ == '__main__':
    main()
