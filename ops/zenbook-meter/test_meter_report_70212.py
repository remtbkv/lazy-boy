"""Lane 70212's known answers for meter-report.py and readmeter.sh (finding 70212-4, lane 70282).

Each case points HOME at a temp directory holding planted ~/lazyboy-sqld files and runs the
script as a subprocess; nothing reads the Zenbook. The cases hold main's behavior. They avoid
finding 70167-6's change to the NUL line, and since 70167-5 (lane 71266) they hold its day choice:
the projection counts every listed day before today's UTC date. The planted days are before any
run date, so all of them are complete and count, the newest file and a named day included.
Run: python3 -m unittest discover -s ops/zenbook-meter
"""
import json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPORT = os.path.join(HERE, "meter-report.py")
READMETER = os.path.join(HERE, "readmeter.sh")


def stmt(fp, rr, rw):
    return {"fp": fp, "sql": "SELECT " + fp, "rr": rr, "rw": rw}


DAYS = {
    "2026-11-01": [
        json.dumps({"ts": "2026-11-01T01:00:00Z", "status": 200,
                    "stmts": [stmt("a", 30_000_000, 100_000), stmt("a", 20_000_000, 0)]}),
        json.dumps({"ts": "2026-11-01T02:00:00Z", "status": 200, "meterError": "cut"}),
        "\0\0\0\0",  # a line the reboot left as NULs
    ],
    "2026-11-02": [json.dumps({"ts": "2026-11-02T01:00:00Z", "status": 200, "stmts": [stmt("b", 100_000_000, 200_000)]})],
    "2026-11-03": [json.dumps({"ts": "2026-11-03T01:00:00Z", "status": 200, "stmts": [stmt("c", 900_000_000, 0)]})],
}


def run_report(test, home, *args):
    r = subprocess.run([sys.executable, REPORT, *args], capture_output=True, text=True,
                       env={**os.environ, "HOME": home})
    test.assertEqual(r.returncode, 0, r.stderr)
    return r.stdout


def run_readmeter(test, home, rr, rw):
    stats = os.path.join(home, "lazyboy-sqld", "data", "dbs", "default", "stats.json")
    os.makedirs(os.path.dirname(stats), exist_ok=True)
    with open(stats, "w") as f:
        json.dump({"id": "x", "rows_read": rr, "rows_written": rw, "storage_bytes_used": 9}, f)
    r = subprocess.run(["bash", READMETER], capture_output=True, text=True, env={**os.environ, "HOME": home})
    test.assertEqual(r.returncode, 0, r.stderr)
    with open(os.path.join(home, "lazyboy-sqld", "readmeter.jsonl")) as f:
        return [json.loads(l) for l in f.read().splitlines()]


class Report(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        logdir = os.path.join(self.tmp.name, "lazyboy-sqld", "querylog")
        os.makedirs(logdir)
        for day, lines in DAYS.items():
            with open(os.path.join(logdir, day + ".jsonl"), "w") as f:
                f.write("\n".join(lines) + "\n")

    def tearDown(self):
        self.tmp.cleanup()

    def test_every_day_and_the_projection_from_the_complete_days(self):
        # R01 R02 R03 R05 R06 R07: sums per day, meter errors (a meterError line and a NUL line),
        # the newest file counted (it is past, so complete; 70167-5), the 30-day average and Turso's free-plan share.
        # Known answer: reads (50M + 100M + 900M) / 3 * 30 = 10,500,000,000 = 2100% of 500M, writes 300K / 3 * 30 = 3,000,000 = 30% of 10M.
        self.assertEqual(run_report(self, self.tmp.name).splitlines(), [
            "2026-11-01  requests=2  rows_read=50,000,000  rows_written=100,000  meter_errors=2",
            "2026-11-02  requests=1  rows_read=100,000,000  rows_written=200,000  meter_errors=0",
            "2026-11-03  requests=1  rows_read=900,000,000  rows_written=0  meter_errors=0",
            "",
            "30-day projection from 3 complete day(s): reads 10,500,000,000 (2100% of Turso free), "
            "writes 3,000,000 (30%)",
        ])

    def test_a_named_day_prints_only_that_day_with_its_top_queries(self):
        # R04. Known answer for the named past day's projection (70167-5): reads 100M * 30 = 3,000,000,000 = 600%, writes 200K * 30 = 6,000,000 = 60%.
        self.assertEqual(run_report(self, self.tmp.name, "2026-11-02").splitlines(), [
            "2026-11-02  requests=1  rows_read=100,000,000  rows_written=200,000  meter_errors=0",
            "   read 100,000,000  write  200,000  calls      1  SELECT b",
            "   -- top writers --",
            "   write  200,000  calls      1  SELECT b",
            "",
            "30-day projection from 1 complete day(s): reads 3,000,000,000 (600% of Turso free), "
            "writes 6,000,000 (60%)",
        ])


class Readmeter(unittest.TestCase):
    def test_each_run_appends_sqlds_two_counters(self):
        # S01 S02
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, "lazyboy-sqld"))
            with open(os.path.join(home, "lazyboy-sqld", "readmeter.jsonl"), "w") as f:
                f.write('{"earlier": 1}\n')
            run_readmeter(self, home, 123, 45)
            lines = run_readmeter(self, home, 130, 47)
            self.assertEqual(lines[0], {"earlier": 1})
            self.assertEqual([(l["rows_read"], l["rows_written"]) for l in lines[1:]], [(123, 45), (130, 47)])
            self.assertRegex(lines[1]["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$")


class Control(unittest.TestCase):
    """Green on every one of lane 70212's mutants: neither case reaches a mutated behavior."""

    def test_control_an_empty_log_prints_nothing(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, "lazyboy-sqld", "querylog"))
            self.assertEqual(run_report(self, home), "")

    def test_control_a_first_run_writes_one_line(self):
        with tempfile.TemporaryDirectory() as home:
            lines = run_readmeter(self, home, 7, 7)
            self.assertEqual([(l["rows_read"], l["rows_written"]) for l in lines], [(7, 7)])


if __name__ == "__main__":
    unittest.main()
