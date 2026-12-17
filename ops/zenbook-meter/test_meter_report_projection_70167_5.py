"""Known answers for meter-report.py: which days the projection uses (finding 70167-5, lanes 70186 and 71261).

The cases are lane 70186's, from its commit 93dcafbe. Planted query logs only: each case runs the
script with HOME pointed at a fresh temp directory holding ~/lazyboy-sqld/querylog/<day>.jsonl, so
it never reads the Zenbook's log. "Today" is the current UTC date, the same clock the script reads.
Run: python3 -m unittest discover -s ops/zenbook-meter
"""
import json, os, re, shutil, subprocess, sys, tempfile, unittest
from datetime import datetime, timezone

REPORT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "meter-report.py")
SELECT = ("aaaa", "SELECT * FROM api_log")


def line(day, rows_read):
    """One logged request holding one statement that read `rows_read` rows."""
    return json.dumps({"ts": f"{day}T08:00:00.000Z", "path": "/v2/pipeline", "status": 200, "ms": 1,
                       "stmts": [{"fp": SELECT[0], "sql": SELECT[1], "rr": rows_read, "rw": 0, "qms": None}]}) + "\n"


def run(files, *args):
    home = tempfile.mkdtemp(prefix="meter_report_")
    try:
        q = os.path.join(home, "lazyboy-sqld", "querylog")
        os.makedirs(q)
        for day, text in files.items():
            with open(os.path.join(q, f"{day}.jsonl"), "w") as f:
                f.write(text)
        p = subprocess.run([sys.executable, REPORT, *args], env={"HOME": home, "PATH": os.environ["PATH"]},
                           capture_output=True, text=True, timeout=30)
        if p.returncode:
            raise AssertionError(p.stderr)
        return p.stdout
    finally:
        shutil.rmtree(home)


def projection(out):
    """(days, projected reads) from the projection line, or None when there is none."""
    m = re.search(r"30-day projection from (\d+) complete day\(s\): reads ([\d,]+) ", out)
    return None if m is None else (int(m[1]), int(m[2].replace(",", "")))


class Projection(unittest.TestCase):
    def test_day_args_project_from_every_named_complete_day(self):
        # Two past days named on the command line: (150 + 300) / 2 * 30 = 6,750 reads (finding 70167-5).
        files = {"2026-11-01": line("2026-11-01", 150), "2026-11-02": line("2026-11-02", 300),
                 "2026-11-04": line("2026-11-04", 600)}
        self.assertEqual(projection(run(files, "2026-11-01", "2026-11-02")), (2, 6750))

    def test_newest_past_day_counts_without_arguments(self):
        # No arguments and the newest file is not today's: it is complete, so it counts (70167-5).
        files = {"2026-11-01": line("2026-11-01", 150), "2026-11-02": line("2026-11-02", 300)}
        self.assertEqual(projection(run(files)), (2, 6750))

    def test_control_today_is_left_out(self):
        # Control: today's file is still filling, so the projection leaves it out, with or without arguments.
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        files = {"2026-11-01": line("2026-11-01", 100), "2026-11-02": line("2026-11-02", 200),
                 today: line(today, 9999)}
        self.assertEqual(projection(run(files)), (2, 4500))
        self.assertIsNone(projection(run(files, today)))


if __name__ == "__main__":
    unittest.main()
