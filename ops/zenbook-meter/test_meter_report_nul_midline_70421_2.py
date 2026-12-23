"""Known answers for meter-report.py when a NUL run starts inside a cut line (finding 70421-2, lane 70469).

A reboot loses unflushed writeback by page, so the zeroed run usually starts at a page boundary
inside a line: the log holds the cut prefix of that line, then the NULs, then the next good line,
with no newline between them. Planted query logs only: each case runs the script with HOME pointed
at a fresh temp directory holding ~/lazyboy-sqld/querylog/<day>.jsonl, so it never reads the
Zenbook's log. The single planted day is before any run date, so a projection line prints too
(finding 70167-5); the cases read only the day line.
Run: python3 -m unittest discover -s ops/zenbook-meter
"""
import json, os, re, shutil, subprocess, sys, tempfile, unittest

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


def day_line(out, day):
    """(requests, rows_read, meter_errors) from a day's summary line."""
    m = re.search(rf"^{day}  requests=(\d+)  rows_read=([\d,]+)  rows_written=[\d,]+  meter_errors=(\d+)$", out, re.M)
    return None if m is None else (int(m[1]), int(m[2].replace(",", "")), int(m[3]))


class NulRunInsideCutLine(unittest.TestCase):
    def test_cut_prefix_is_one_error_and_the_next_good_line_counts(self):
        # The third line's tail was in the lost page: its first 25 characters, then the NULs, then
        # the next append. The cut prefix is one meter error; the 7-row line after the NULs still
        # counts in the day's sums (finding 70421-2).
        day = "2026-11-01"
        cut = line(day, 3)[:25]
        files = {day: line(day, 5) + cut + "\0" * 40 + line(day, 7)}
        self.assertEqual(day_line(run(files), day), (2, 12, 1))


if __name__ == "__main__":
    unittest.main()
