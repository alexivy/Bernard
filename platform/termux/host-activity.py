#!/usr/bin/env python3
"""Hold Termux's app-global wake lock while a broker busy episode lives."""
import fcntl
import json
import os
import secrets
import select
import signal
import subprocess
import sys
import tempfile
from contextlib import contextmanager

STOPPED = False
BOOT = ROOT = PREFIX = ""


class Failure(Exception):
    pass


def read_text(path, limit):
    with open(path, encoding="utf-8") as stream:
        text = stream.read(limit + 1)
    if len(text) > limit:
        raise Failure("registry_invalid")
    return text


def birth(pid):
    try:
        os.kill(pid, 0)
        fields = read_text(f"/proc/{pid}/stat", 8192).rsplit(")", 1)[1].split()
        return None if fields[0] in ("Z", "X") else fields[19]
    except (ProcessLookupError, FileNotFoundError):
        return None


def alive(owner):
    return owner["boot"] == BOOT and birth(owner["pid"]) == owner["birth"]


def stop(_signal, _frame):
    global STOPPED
    STOPPED = True


def save(state):
    descriptor, path = tempfile.mkstemp(prefix=".state-", dir=ROOT)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(state, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(path, os.path.join(ROOT, "state.json"))
    finally:
        if os.path.exists(path):
            os.unlink(path)


@contextmanager
def registry():
    descriptor = os.open(os.path.join(ROOT, "lock"),
                         os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            state = json.loads(read_text(os.path.join(ROOT, "state.json"), 1048576))
        except FileNotFoundError:
            state = {"owners": {}, "held": False}
        if (not isinstance(state, dict) or not isinstance(state.get("owners"), dict)
                or not isinstance(state.get("held"), bool)):
            raise Failure("registry_invalid")
        state["owners"] = {key: owner for key, owner in state["owners"].items()
                           if alive(owner)}
        yield state


def command(acquire):
    name = "termux-wake-lock" if acquire else "termux-wake-unlock"
    try:
        subprocess.run([os.path.join(PREFIX, "bin", name)],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10, check=True)
    except (OSError, subprocess.SubprocessError):
        raise Failure("acquire_failed" if acquire else "unlock_failed") from None


def release(state, key):
    state["owners"].pop(key, None)
    save(state)
    if not state["owners"] and state["held"]:
        command(False)  # Keep held intent if unlocking fails.
        state["held"] = False
        save(state)


def main():
    global BOOT, ROOT, PREFIX
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, stop)
    PREFIX = os.environ.get("PREFIX", "/data/data/com.termux/files/usr")
    if not os.path.isabs(PREFIX):
        raise Failure("prefix_invalid")
    ROOT = os.path.join(PREFIX, "var", "run", "bernard-host-activity")
    os.makedirs(ROOT, mode=0o700, exist_ok=True)
    os.chmod(ROOT, 0o700)
    BOOT = read_text("/proc/sys/kernel/random/boot_id", 128).strip()
    parent = {"pid": os.getppid(), "boot": BOOT}
    parent["birth"] = birth(parent["pid"])
    owner = {"pid": os.getpid(), "birth": birth(os.getpid()), "boot": BOOT}
    if not BOOT or not parent["birth"] or not owner["birth"]:
        raise Failure("identity_failed")
    key = f"{owner['pid']}-{secrets.token_hex(16)}"
    registered = False
    try:
        with registry() as state:
            first = not state["owners"]
            state["owners"][key] = owner
            state["held"] = True  # Persist intent before the external command.
            save(state)
            try:
                if first:
                    command(True)
            except Failure:
                release(state, key)
                raise
            registered = True
        if not STOPPED and alive(parent):
            sys.stdout.write('{"version":1,"ready":true}\n')
            sys.stdout.flush()
            while not STOPPED and alive(parent):
                readable, _, _ = select.select([0], [], [], 1)
                if readable and not os.read(0, 4096):
                    break
    finally:
        if registered:
            with registry() as state:
                release(state, key)


if __name__ == "__main__":
    try:
        main()
    except Failure as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except Exception:
        print("host_activity_failed", file=sys.stderr)
        sys.exit(1)
