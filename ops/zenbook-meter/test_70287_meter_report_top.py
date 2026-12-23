"""Lane 70287, finding 70287-3: meter-report.py's named-day lists are its top readers and top
writers, largest first. test_meter_report_70212.py plants one query per day, so the two sort
keys (`-kv[1][1]`, `-kv[1][2]`) can be flipped and the 15/8 cuts then keep the smallest queries.

Green at main 61d0d71, red on M282a and M282b (REPORT.md, Unit 3). Synthetic log lines only.
Run: python3 -m unittest discover -s ops/zenbook-meter
"""
import json, os, subprocess, sys, tempfile, unittest

REPORT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "meter-report.py")
DAY = "2026-11-05"


class NamedDayTopLists(unittest.TestCase):
    def run_day(self, lines):
        with tempfile.TemporaryDirectory() as home:
            logdir = os.path.join(home, "lazyboy-sqld", "querylog")
            os.makedirs(logdir)
            with open(os.path.join(logdir, DAY + ".jsonl"), "w") as f:
                f.write("\n".join(json.dumps(l) for l in lines) + "\n")
            r = subprocess.run([sys.executable, REPORT, DAY], capture_output=True, text=True,
                               env={**os.environ, "HOME": home})
            self.assertEqual(r.returncode, 0, r.stderr)
            return r.stdout.splitlines()

    def test_twenty_queries_list_the_fifteen_largest_readers_and_eight_largest_writers_first(self):
        # q01 reads 1M and writes 20K ... q20 reads 20M and writes 1K: readers and writers rank opposite.
        stmts = [{"fp": "q%02d" % i, "sql": "SELECT q%02d" % i, "rr": i * 1_000_000, "rw": (21 - i) * 1_000}
                 for i in range(1, 21)]
        out = self.run_day([{"ts": DAY + "T01:00:00Z", "status": 200, "stmts": stmts}])
        cut = out.index("   -- top writers --")
        readers = [l.split()[-1] for l in out[1:cut]]
        writers = [l.split()[-1] for l in out[cut + 1:-2]]
        self.assertEqual(readers, ["q%02d" % i for i in range(20, 5, -1)])
        self.assertEqual(writers, ["q%02d" % i for i in range(1, 9)])
        # Known answer for the past day's projection (70167-5): reads 210M * 30 = 6,300,000,000 = 1260%, writes 210K * 30 = 6,300,000 = 63%.
        self.assertEqual(out[-2:], ["", "30-day projection from 1 complete day(s): reads 6,300,000,000 "
                                        "(1260% of Turso free), writes 6,300,000 (63%)"])

    def test_control_one_query_is_listed_in_both(self):
        out = self.run_day([{"ts": DAY + "T01:00:00Z", "status": 200,
                             "stmts": [{"fp": "only", "sql": "SELECT only", "rr": 5, "rw": 2}]}])
        self.assertEqual([l.split()[-1] for l in out[1:-2]], ["only", "--", "only"])
        # Known answer for the past day's projection (70167-5): reads 5 * 30 = 150, writes 2 * 30 = 60, each 0% of the free plan.
        self.assertEqual(out[-2:], ["", "30-day projection from 1 complete day(s): reads 150 (0% of Turso free), writes 60 (0%)"])


if __name__ == "__main__":
    unittest.main()
