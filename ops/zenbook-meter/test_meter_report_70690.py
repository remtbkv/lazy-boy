"""Known answers for meter-report.py's call counts and UTF-8 tolerance (finding 70690-3, lane 70743).

Lane 70690's hand mutants R11 (meter-report.py:18 `errors="replace"` -> strict decoding) and R15
(:34 `q[0] += 1` -> `q[0] = 1`) passed every other test: a named day's calls column, and a reboot's
cut prefix that ends inside a multi-byte character. Planted query logs only: each case runs the
script with HOME pointed at a fresh temp directory holding ~/lazyboy-sqld/querylog/<day>.jsonl, so
it never reads the Zenbook's log. One planted day, before any run date, so it is complete and the
projection line counts it (finding 70167-5).
Run: python3 -m unittest discover -s ops/zenbook-meter
"""
import json, os, shutil, subprocess, sys, tempfile, unittest

REPORT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "meter-report.py")
DAY = "2026-11-07"


def line(fp, sql, rr, rw=0):
    """One logged request holding one statement that read `rr` rows and wrote `rw`."""
    return json.dumps({"ts": DAY + "T08:00:00.000Z", "path": "/v2/pipeline", "status": 200, "ms": 1,
                       "stmts": [{"fp": fp, "sql": sql, "rr": rr, "rw": rw, "qms": None}]},
                      ensure_ascii=False) + "\n"


def run(data, *args):
    home = tempfile.mkdtemp(prefix="meter_report_70690_")
    try:
        q = os.path.join(home, "lazyboy-sqld", "querylog")
        os.makedirs(q)
        with open(os.path.join(q, DAY + ".jsonl"), "wb") as f:
            f.write(data)
        p = subprocess.run([sys.executable, REPORT, *args], env={"HOME": home, "PATH": os.environ["PATH"]},
                           capture_output=True, text=True, timeout=30)
        return p.returncode, p.stdout, p.stderr
    finally:
        shutil.rmtree(home)


class MeterReport70690(unittest.TestCase):
    def test_a_named_day_counts_each_querys_calls(self):
        # R15 (meter-report.py:34 q[0] += 1): calls is the number of times the query ran that day
        data = (line("a", "SELECT a", 5) * 3 + line("b", "SELECT b", 1)).encode()
        rc, out, err = run(data, DAY)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out.splitlines()[1:3], [
            "   read          15  write        0  calls      3  SELECT a",
            "   read           1  write        0  calls      1  SELECT b",
        ])

    def test_a_cut_prefix_ending_inside_a_utf8_character_is_one_meter_error(self):
        # R11 (meter-report.py:18 errors="replace"): the reboot's page-granular loss can cut a line
        # inside a multi-byte character (a song or artist name in logged SQL); the report must still
        # run, count the cut prefix as one meter error and the good line after the NULs in the sums.
        cut = line("c", "SELECT 'Beyoncé'", 9).encode()
        cut = cut[: cut.index("é".encode()) + 1]  # the first byte of a two-byte character
        data = line("a", "SELECT a", 5).encode() + cut + b"\0" * 40 + line("a", "SELECT a", 7).encode()
        rc, out, err = run(data)
        self.assertEqual(rc, 0, err)
        self.assertEqual(out.splitlines()[0], DAY + "  requests=2  rows_read=12  rows_written=0  meter_errors=1")

    def test_control_plain_lines(self):
        rc, out, err = run((line("a", "SELECT a", 5) + line("a", "SELECT a", 7)).encode())
        self.assertEqual(rc, 0, err)
        # Known answer for the past day's projection (70167-5): reads 12 * 30 = 360, writes 0, each 0% of the free plan.
        self.assertEqual(out.splitlines(), [DAY + "  requests=2  rows_read=12  rows_written=0  meter_errors=0", "",
                                            "30-day projection from 1 complete day(s): reads 360 (0% of Turso free), writes 0 (0%)"])


if __name__ == "__main__":
    unittest.main()
