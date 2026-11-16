"""隔离工作区中的 knowledge-query CLI 回归测试。"""

import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "knowledge-query"


class KnowledgeQueryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="truman-query-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for directory in ("tools", "topics", "knowledge", "notebook"):
            (self.root / directory).mkdir()
        self.script = self.root / "tools" / "knowledge-query"
        shutil.copyfile(SCRIPT, self.script)
        (self.root / "topics" / "topic_category_work.md").write_text(
            "---\ncategory: work\ntopics:\n"
            "  - name: work#research\n    introduction: 研究\n"
            "  - name: work#debugging\n    introduction: 排障\n---\n",
            encoding="utf-8",
        )
        for scope in ("knowledge", "notebook"):
            (self.root / scope / "README.md").write_text(
                "# 索引无 Metadata\n", encoding="utf-8"
            )
        self.write_doc("knowledge", "z.md", "work#research")
        self.write_doc("knowledge", "a.md", "work#research|work#debugging")
        self.write_doc("notebook", "a.md", "work#research")
        self.write_doc("notebook", "b.md", "work#debugging")

    def write_doc(self, scope, name, topics):
        extra = "source_worklogs: 00000000-0000-4000-8000-000000000000\n" if scope == "notebook" else ""
        (self.root / scope / name).write_text(
            f"---\ntopics: {topics}\nintroduction: 已核实内容\n{extra}---\n"
            "BODY_MUST_NOT_BE_RETURNED\n",
            encoding="utf-8",
        )

    def run_query(self, *args):
        return subprocess.run(
            [sys.executable, str(self.script), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def paths(self, result):
        return [
            line.removeprefix("path: ")
            for line in result.stdout.splitlines()
            if line.startswith("path: ")
        ]

    @property
    def usage_db(self):
        return self.root / ".local" / "knowledge-query" / "usage.sqlite3"

    def usage_rows(self, sql):
        with sqlite3.connect(self.usage_db) as connection:
            return connection.execute(sql).fetchall()

    def test_usage_all_records_one_event_and_unique_final_candidates(self):
        result = self.run_query("--scope", "all", "work#research|work#research")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        rows = self.usage_rows(
            "SELECT scope,mode,topic_expression,status,error_kind,result_count,duration_ms,"
            "started_at_utc FROM query_events"
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][:6],
                         ("all", "topic", "work#research|work#research", "success", None, 3))
        self.assertGreaterEqual(rows[0][6], 0)
        self.assertTrue(rows[0][7].endswith("+00:00"))
        self.assertNotIn(".", rows[0][7])
        self.assertEqual(self.usage_rows(
            "SELECT document_path,position FROM query_hits ORDER BY position"
        ), [("knowledge/a.md", 1), ("knowledge/z.md", 2), ("notebook/a.md", 3)])
        self.assertEqual(self.usage_rows("PRAGMA user_version"), [(1,)])
        self.assertEqual(self.usage_rows("PRAGMA foreign_key_check"), [])

    def test_usage_distinguishes_empty_syntax_and_partial_scope_failure(self):
        self.run_query("work#research & !work#research")
        self.run_query("work#missing")
        (self.root / "notebook" / "bad.md").write_text("bad metadata\n")
        self.run_query("--scope", "all", "work#research")
        (self.root / "notebook").rename(self.root / "notebook-absent")
        self.run_query("--scope", "all", "work#research")
        self.assertEqual(self.usage_rows(
            "SELECT status,error_kind,result_count FROM query_events ORDER BY rowid"
        ), [("success", None, 0), ("error", "query_syntax", None),
            ("error", "metadata", None), ("error", "metadata", None)])
        self.assertEqual(self.usage_rows("SELECT * FROM query_hits"), [])

    def test_help_and_argument_rejection_do_not_create_usage_db(self):
        self.assertEqual(self.run_query("--help").returncode, 0)
        self.assertEqual(self.run_query("--scope", "invalid", "work#research").returncode, 2)
        self.assertFalse(self.usage_db.exists())

    def test_usage_failure_keeps_query_output_and_original_error_code(self):
        (self.root / ".local").write_text("not a directory")
        result = self.run_query("work#research")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(self.paths(result)), 2)
        self.assertIn("本次查询统计未保存", result.stderr)
        invalid = self.run_query("work#missing")
        self.assertEqual((invalid.returncode, invalid.stdout), (2, ""))
        self.assertIn("本次查询统计未保存", invalid.stderr)

    def test_usage_transaction_rolls_back_event_when_hit_write_fails(self):
        self.run_query("work#research")
        with sqlite3.connect(self.usage_db) as connection:
            connection.execute("""
                CREATE TRIGGER fail_hit BEFORE INSERT ON query_hits
                BEGIN SELECT RAISE(ABORT, 'injected hit failure'); END
            """)
        result = self.run_query("work#research")
        self.assertEqual(result.returncode, 0)
        self.assertIn("本次查询统计未保存", result.stderr)
        self.assertEqual(self.usage_rows("SELECT count(*) FROM query_events"), [(1,)])
        self.assertEqual(self.usage_rows("SELECT count(*) FROM query_hits"), [(2,)])

    def test_usage_concurrent_first_creation_and_writes(self):
        processes = [subprocess.Popen(
            [sys.executable, str(self.script), "--scope", "all", "work#research"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) for _ in range(8)]
        for process in processes:
            _, stderr = process.communicate(timeout=10)
            self.assertEqual((process.returncode, stderr), (0, ""))
        self.assertEqual(self.usage_rows("SELECT count(*) FROM query_events"), [(8,)])
        self.assertEqual(self.usage_rows("SELECT count(*) FROM query_hits"), [(24,)])
        self.assertEqual(self.usage_rows("PRAGMA integrity_check"), [("ok",)])

    def test_usage_sql_daily_and_document_aggregation(self):
        self.run_query("work#research")
        self.run_query("work#research")
        self.run_query("work#research & !work#research")
        self.run_query("work#missing")
        with sqlite3.connect(self.usage_db) as connection:
            ids = [row[0] for row in connection.execute("SELECT id FROM query_events ORDER BY rowid")]
            # 北京时间 23:59:59 和次日 00:00:00，验证注释里的日界线 SQL。
            for event_id, timestamp in zip(ids, [
                "2026-09-22T15:59:59+00:00",
                "2026-09-22T16:00:00+00:00",
                "2026-09-22T16:00:01+00:00",
                "2026-09-22T16:00:02+00:00",
            ]):
                connection.execute("UPDATE query_events SET started_at_utc=? WHERE id=?",
                                   (timestamp, event_id))
        self.assertEqual(self.usage_rows("""
            SELECT date(started_at_utc, '+8 hours'), count(*), sum(status='error'),
                   sum(CASE WHEN status='success' AND result_count=0 THEN 1 ELSE 0 END)
            FROM query_events GROUP BY 1 ORDER BY 1
        """), [("2026-09-22", 1, 0, 0), ("2026-09-23", 3, 1, 1)])
        self.assertEqual(self.usage_rows("""
            SELECT h.document_path,count(*) FROM query_hits h
            JOIN query_events e ON e.id=h.event_id WHERE e.status='success'
            GROUP BY h.document_path ORDER BY h.document_path
        """), [("knowledge/a.md", 2), ("knowledge/z.md", 2)])

    def test_default_remains_knowledge(self):
        default = self.run_query("work#research")
        explicit = self.run_query("--scope", "knowledge", "work#research")
        self.assertEqual(default.returncode, 0)
        self.assertEqual(default.stdout, explicit.stdout)
        self.assertEqual(len(self.paths(default)), 2)
        self.assertNotIn("/notebook/", default.stdout)

    def test_all_is_ordered_union_of_both_scopes(self):
        knowledge = self.run_query("work#research")
        notebook = self.run_query("--scope", "notebook", "work#research")
        combined = self.run_query("work#research", "--scope", "all")
        self.assertEqual(combined.returncode, 0)
        self.assertEqual(combined.stdout, knowledge.stdout + "\n" + notebook.stdout)
        self.assertEqual(
            self.paths(combined),
            [str((self.root / relative).resolve()) for relative in (
                "knowledge/a.md", "knowledge/z.md", "notebook/a.md"
            )],
        )
        self.assertIn("source_worklogs:", combined.stdout)
        self.assertNotIn("BODY_MUST_NOT_BE_RETURNED", combined.stdout)
        self.assertNotIn("README.md", combined.stdout)

    def test_notebook_hit_survives_no_knowledge_hit(self):
        result = self.run_query("--scope", "all", "work#debugging AND NOT work#research")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.paths(result), [str((self.root / "notebook/b.md").resolve())])

    def test_boolean_operators_and_empty_result(self):
        result = self.run_query("--scope", "all", "(work#research OR work#debugging) AND NOT work#debugging")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(self.paths(result)), 2)
        empty = self.run_query("--scope", "all", "work#research AND NOT work#research")
        self.assertEqual((empty.returncode, empty.stdout), (0, ""))

    def test_invalid_queries_do_not_emit_partial_results(self):
        for expression in (
            "", "work#research AND", "work#missing", "work#research &&",
            "work#research ||| work#debugging", "work#research &&& work#debugging",
            "work#research & | work#debugging", "!", "work#research ! work#debugging",
        ):
            with self.subTest(expression=expression):
                result = self.run_query("--scope", "all", expression)
                self.assertEqual((result.returncode, result.stdout), (2, ""))

    def test_symbol_aliases_match_word_operators(self):
        expected = self.run_query(
            "--scope", "all", "(work#research OR work#debugging) AND NOT work#debugging"
        )
        self.assertEqual(expected.returncode, 0)
        for and_op in ("AND", "&&", "&"):
            for or_op in ("OR", "||", "|"):
                for not_op in ("NOT", "!"):
                    expression = f"(work#research {or_op} work#debugging) {and_op} {not_op} work#debugging"
                    with self.subTest(expression=expression):
                        result = self.run_query("--scope", "all", expression)
                        self.assertEqual((result.returncode, result.stdout), (0, expected.stdout))

    def test_symbol_precedence_adjacency_and_repeated_not(self):
        cases = (
            ("work#research|work#debugging&!work#research", ("knowledge/a.md", "knowledge/z.md", "notebook/a.md", "notebook/b.md")),
            ("(work#research||work#debugging)&&!work#research", ("notebook/b.md",)),
            ("!!work#debugging", ("knowledge/a.md", "notebook/b.md")),
            ("work#research and !work#debugging", ("knowledge/z.md", "notebook/a.md")),
        )
        for expression, expected in cases:
            with self.subTest(expression=expression):
                result = self.run_query("--scope", "all", expression)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(self.paths(result), [str((self.root / name).resolve()) for name in expected])

    def test_bad_notebook_metadata_does_not_emit_knowledge_results(self):
        (self.root / "notebook" / "bad.md").write_text("not metadata\n", encoding="utf-8")
        combined = self.run_query("--scope", "all", "work#research")
        self.assertEqual((combined.returncode, combined.stdout), (1, ""))
        self.assertEqual(self.run_query("work#research").returncode, 0)

    def test_missing_notebook_fails_only_scopes_that_need_it(self):
        (self.root / "notebook").rename(self.root / "notebook-absent")
        for scope in ("all", "notebook"):
            with self.subTest(scope=scope):
                result = self.run_query("--scope", scope, "work#research")
                self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertEqual(self.run_query("work#research").returncode, 0)


if __name__ == "__main__":
    unittest.main()
