"""Lane 72747: a cursor step's rows are null in the query log (sqld reports no counters for it).
meter-report.py sums the known rows and counts the unknown ones, in a throwaway HOME."""
import json, os, subprocess, sys, tempfile, unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "meter-report.py")
DAY = "2026-11-01"


class Unmetered(unittest.TestCase):
    def test_null_rows_are_counted_apart_from_the_sums(self):
        stmt = lambda rr, rw: {"fp": "a", "sql": "SELECT a", "rr": rr, "rw": rw, "qms": None}
        with tempfile.TemporaryDirectory() as home:
            log = os.path.join(home, "lazyboy-sqld", "querylog")
            os.makedirs(log)
            with open(os.path.join(log, DAY + ".jsonl"), "w") as f:
                f.write(json.dumps({"ts": DAY + "T00:00:00Z", "stmts": [stmt(5, 1), stmt(None, None)]}) + "\n")
            p = subprocess.run([sys.executable, SCRIPT, DAY], env={**os.environ, "HOME": home}, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stdout.splitlines()[0],
                         DAY + "  requests=1  rows_read=5  rows_written=1  meter_errors=0  unmetered_statements=1")


if __name__ == "__main__":
    unittest.main()
