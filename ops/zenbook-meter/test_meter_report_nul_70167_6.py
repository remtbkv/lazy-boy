"""Known answers for meter-report.py's line after a NUL run (finding 70167-6, lanes 70186 and 70407).

Planted query logs only: each case runs the script with HOME pointed at a fresh temp directory
holding ~/lazyboy-sqld/querylog/<day>.jsonl, so it never reads the Zenbook's log. The single
planted day is before any run date, so a projection line prints too (finding 70167-5); the cases
read only the day line.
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


class NulRun(unittest.TestCase):
    def test_nul_run_does_not_cost_the_next_good_line(self):
        # After a reboot the NUL run takes the lost line's newline too, so the next append starts
        # on the NULs' line; it still counts in the day's sums (finding 70167-6).
        files = {"2026-11-01": line("2026-11-01", 5) + "\0" * 40 + line("2026-11-01", 7)}
        self.assertEqual(day_line(run(files), "2026-11-01"), (2, 12, 0))

    def test_control_nul_only_line_is_a_meter_error(self):
        # Control: a line holding only NULs is still one meter error and no request.
        files = {"2026-11-01": line("2026-11-01", 5) + "\0\0\0\0\n" + line("2026-11-01", 7)}
        self.assertEqual(day_line(run(files), "2026-11-01"), (2, 12, 1))


if __name__ == "__main__":
    unittest.main()
