"""Worklog CLI contract and failure recovery in disposable workspaces."""
import os
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


TOOLS = Path(__file__).resolve().parents[1]
HEADER = "uuid,time,status,topics,task\n"
UUID = "00000000-0000-4000-8000-000000000001"
ROW = f"{UUID},20261017 120000,processing,work#research,原始记录\n"


class WorklogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="truman-worklog-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "tools").mkdir()
        (self.root / "topics").mkdir()
        for name in ("worklog.sh", "worklog_validate.py"):
            shutil.copy2(TOOLS / name, self.root / "tools" / name)
        self.registry = self.root / "topics/topic_category_work.md"
        self.registry.write_text("---\ncategory: work\ntopics:\n"
                                 "  - name: work#research\n    introduction: 研究\n"
                                 "  - name: work#debugging\n    introduction: 排障\n---\n")
        self.csv = self.root / "worklog.csv"
        self.csv.write_text(HEADER + ROW)

    def command(self, *args):
        return [shutil.which("sh"), str(self.root / "tools/worklog.sh"), *args]

    def run_cli(self, *args):
        return subprocess.run(self.command(*args), cwd=self.root, capture_output=True,
                              text=True, timeout=10)

    def assert_clean(self):
        self.assertFalse((self.root / ".worklog.lock").exists())
        self.assertEqual(list(self.root.glob(".worklog.csv.*")), [])

    def assert_rejected_unchanged(self, *args):
        before = self.csv.read_bytes()
        result = self.run_cli(*args)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.csv.read_bytes(), before)
        self.assert_clean()
        return result

    def test_add_update_preserves_identity_other_rows_and_permissions(self):
        self.csv.chmod(0o600)
        result = self.run_cli("add", "--status", "pending", "--topics", "work#research|work#debugging", "--task", "中文摘要")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        new_uuid = result.stdout.strip()
        self.assertRegex(new_uuid, r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        result = self.run_cli("update", "--uuid", new_uuid, "--status", "completed", "--task", "验证通过")
        self.assertEqual((result.returncode, result.stdout), (0, new_uuid + "\n"))
        lines = self.csv.read_text().splitlines()
        self.assertEqual(lines[1] + "\n", ROW)
        fields = lines[2].split(",")
        self.assertEqual(fields[0], new_uuid)
        self.assertRegex(fields[1], r"^[0-9]{8} [0-9]{6}$")
        self.assertEqual(fields[2:], ["completed", "work#research|work#debugging", "验证通过"])
        self.assertEqual(self.csv.stat().st_mode & 0o777, 0o644)
        self.assertEqual(self.run_cli("validate").stdout, "ok\n")
        self.assert_clean()

    def test_invalid_arguments_never_change_file(self):
        for args in [
            ("add", "--status", "bad", "--topics", "work#research", "--task", "x"),
            ("update", "--uuid", UUID),
            ("update", "--uuid", "invalid", "--status", "completed"),
            ("update", "--uuid", UUID, "--status"),
            ("validate", "extra"),
            ("unknown",),
        ]:
            with self.subTest(args=args):
                self.assert_rejected_unchanged(*args)
        for value in ["", "a,b", 'a"b', "a\\b", "a\nb"]:
            with self.subTest(task=value):
                self.assert_rejected_unchanged("update", "--uuid", UUID, "--task", value)
        for value in ["work#missing", "work#research|work#research", "work#research|", "work research"]:
            with self.subTest(topics=value):
                self.assert_rejected_unchanged("update", "--uuid", UUID, "--topics", value)

    def test_missing_uuid_never_changes_file(self):
        result = self.assert_rejected_unchanged("update", "--uuid", "00000000-0000-4000-8000-000000000002", "--status", "completed")
        self.assertIn("UUID 未找到", result.stderr)

    def test_corrupt_original_refuses_update_and_add(self):
        for contents in [
            "", "wrong,header,with,five,fields\n", HEADER + "bad,row\n",
            HEADER + ROW.replace(UUID, "bad"),
            HEADER + ROW.replace("20261017 120000", "2026-10-17"),
            HEADER + ROW.replace("processing", "unknown"),
            HEADER + ROW.replace("work#research", "work#missing"),
            HEADER + ROW.replace("work#research", "work#research|work#research"),
            HEADER + ROW.replace("原始记录", 'bad"task'),
            HEADER + ROW.replace("原始记录", "bad\\task"),
            HEADER + ROW.replace("原始记录", ""),
            HEADER + ROW + "bad,last,row,without,newline",  # final row must also be checked
        ]:
            for operation in ("update", "add"):
                with self.subTest(contents=contents, operation=operation):
                    self.csv.write_text(contents)
                    args = ("update", "--uuid", UUID, "--task", "新摘要") if operation == "update" else ("add", "--status", "pending", "--topics", "work#research", "--task", "新摘要")
                    self.assert_rejected_unchanged(*args)

    def test_registry_must_be_closed_metadata_of_matching_category(self):
        for metadata in [
            "# body only\n  - name: work#research\n",
            "---\ncategory: work\n  - name: work#research\n",  # unclosed
            "---\ncategory: other\n  - name: work#research\n---\n",
            "---\ncategory: work\n---\n  - name: work#research\n",  # body spoof
        ]:
            with self.subTest(metadata=metadata):
                self.registry.write_text(metadata)
                self.assert_rejected_unchanged("validate")
        self.registry.unlink()
        self.assert_rejected_unchanged("validate")

    def test_last_valid_row_without_final_lf_and_unicode_text(self):
        self.csv.write_text((HEADER + ROW).rstrip("\n").replace("原始记录", "甲\u2028乙"))
        self.assertEqual(self.run_cli("validate").returncode, 0)
        self.assertEqual(self.run_cli("update", "--uuid", UUID, "--status", "completed").returncode, 0)
        self.assertIn("甲\u2028乙", self.csv.read_text())
        self.assert_clean()

    def test_candidate_failure_cleans_temp_file_and_preserves_original(self):
        validator = self.root / "tools/worklog_validate.py"
        validator.write_text("import sys\nfrom pathlib import Path\n"
                             "if Path(sys.argv[1]).name.startswith('.worklog.csv.'):\n"
                             "    sys.stderr.write('worklog: injected candidate rejection\\n')\n"
                             "    sys.exit(1)\n" + validator.read_text())
        result = self.assert_rejected_unchanged("update", "--uuid", UUID, "--task", "候选改动")
        self.assertIn("injected candidate rejection", result.stderr)

    def slow_validator(self):
        validator = self.root / "tools/worklog_validate.py"
        validator.write_text("import time\nfrom pathlib import Path\n"
                             f"gate = Path({str(self.root / 'release')!r})\n"
                             f"Path({str(self.root / 'ready')!r}).touch()\n"
                             "while not gate.exists(): time.sleep(0.01)\n" + validator.read_text())

    def writer(self):
        proc = subprocess.Popen(self.command("update", "--uuid", UUID, "--task", "写入完成"),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                start_new_session=True)
        self.addCleanup(self.stop_writer, proc)
        deadline = time.monotonic() + 5
        while not (self.root / "ready").exists():
            if time.monotonic() > deadline:
                self.fail("writer did not reach validation")
            time.sleep(0.01)
        return proc

    @staticmethod
    def stop_writer(proc):
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
        proc.communicate(timeout=5)

    def test_competing_writers_fail_without_overwriting_active_writer(self):
        self.slow_validator()
        proc = self.writer()
        before = self.csv.read_bytes()
        competitors = [subprocess.Popen(self.command("update", "--uuid", UUID, "--task", "冲突改动"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(3)]
        for other in competitors:
            stdout, stderr = other.communicate(timeout=5)
            self.assertEqual(other.returncode, 1)
            self.assertEqual(stdout, "")
            self.assertIn("流水账正由另一个进程修改", stderr)
        self.assertEqual(self.csv.read_bytes(), before)
        (self.root / "release").touch()
        stdout, stderr = proc.communicate(timeout=5)
        self.assertEqual((proc.returncode, stdout, stderr), (0, UUID + "\n", ""))
        self.assertIn("写入完成", self.csv.read_text())
        self.assert_clean()

    def test_termination_releases_lock_and_preserves_original(self):
        self.slow_validator()
        before = self.csv.read_bytes()
        proc = self.writer()
        os.killpg(proc.pid, signal.SIGTERM)
        proc.communicate(timeout=5)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(self.csv.read_bytes(), before)
        self.assert_clean()


if __name__ == "__main__":
    unittest.main()
