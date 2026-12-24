#!/usr/bin/env python3
"""Roll up the store meter's log (~/lazyboy-sqld/querylog/*.jsonl): exact rows read/written per
UTC day and per query, plus a 30-day projection against Turso's free plan.

    python3 ~/lazyboy-sqld/meter-report.py            # every logged day
    python3 ~/lazyboy-sqld/meter-report.py 2026-10-13 # one day, with its top queries
"""
import glob, json, os, sys
from collections import defaultdict
from datetime import datetime, timezone

LOG_DIR = os.path.expanduser("~/lazyboy-sqld/querylog")
FREE_READS, FREE_WRITES = 500_000_000, 10_000_000


def load(day):
    per_q = defaultdict(lambda: [0, 0, 0, ""])  # fp -> [calls, rows_read, rows_written, sql]
    reqs = errors = unmetered = 0
    for line in open(os.path.join(LOG_DIR, f"{day}.jsonl"), errors="replace"):
        # The Zenbook's 3 AM reboot can leave a run of NUL bytes where unflushed lines were. It
        # takes their newline too, so the next good line starts after the NULs: parse the text
        # after the last NUL. The run starts at a lost page's boundary, usually inside a line, so
        # a cut prefix can sit before it: that prefix is one meter error (finding 70421-2).
        cut, _, line = line.rpartition("\0")
        errors += bool(cut.strip("\0"))
        try:
            e = json.loads(line)
        except ValueError:
            errors += 1
            continue
        reqs += 1
        errors += "meterError" in e
        for s in e.get("stmts", []):
            q = per_q[s["fp"]]
            unmetered += s["rr"] is None  # a cursor step: sqld reports no counters for it
            q[0] += 1; q[1] += s["rr"] or 0; q[2] += s["rw"] or 0; q[3] = s["sql"]
    return per_q, reqs, errors, unmetered


days = sorted(os.path.basename(p)[:10] for p in glob.glob(os.path.join(LOG_DIR, "*.jsonl")))
if len(sys.argv) > 1:
    days = [d for d in days if d in sys.argv[1:]]

for day in days:
    per_q, reqs, errors, unmetered = load(day)
    rr = sum(q[1] for q in per_q.values()); rw = sum(q[2] for q in per_q.values())
    print(f"{day}  requests={reqs}  rows_read={rr:,}  rows_written={rw:,}  meter_errors={errors}"
          + (f"  unmetered_statements={unmetered}" if unmetered else ""))
    if len(sys.argv) > 1:
        for fp, (calls, r, w, sql) in sorted(per_q.items(), key=lambda kv: -kv[1][1])[:15]:
            print(f"   read {r:>11,}  write {w:>8,}  calls {calls:>6}  {sql[:90]}")
        print("   -- top writers --")
        for fp, (calls, r, w, sql) in sorted(per_q.items(), key=lambda kv: -kv[1][2])[:8]:
            print(f"   write {w:>8,}  calls {calls:>6}  {sql[:90]}")

# Projection from complete days only: every listed day before today's UTC date (today's file is still filling).
today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
full = [d for d in days if d < today]
if full:
    tot = [load(d)[0] for d in full]
    rr = sum(sum(q[1] for q in t.values()) for t in tot) / len(full) * 30
    rw = sum(sum(q[2] for q in t.values()) for t in tot) / len(full) * 30
    print(f"\n30-day projection from {len(full)} complete day(s): reads {rr:,.0f} "
          f"({rr / FREE_READS:.0%} of Turso free), writes {rw:,.0f} ({rw / FREE_WRITES:.0%})")
