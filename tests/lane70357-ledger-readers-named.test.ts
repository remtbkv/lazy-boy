// Lane 70357 (hand mutant R31 over src/lib/read-costs.ts at 523a6e6). /usage draws every name in
// LEDGER_READERS on every day, in that order; a reader the ledger records that is missing from the
// list "still renders; it just sorts after these, alphabetically" (read-costs.ts:303-304 at 1b57aa29). So a name
// dropped from the list moves its line to the bottom of /usage, out of the place two days are
// compared by, and no test failed: `"history_refresh"` removed passed every ledger, usage and
// /usage test and the full suite. Lane 70146 checked the 16 names by hand ("16 of 16"); this row
// keeps the check. It reads every reader name src/ charges through ledgerAdd, ledgerAddLinear or
// ledgerSyncCall and holds the two sets equal.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEDGER_READERS, RESERVED_READERS } from "@/lib/read-costs";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

function chargedReaders(): Set<string> {
  const names = new Set<string>();
  for (const file of sources(join(process.cwd(), "src"))) {
    const text = readFileSync(file, "utf8");
    for (const call of text.matchAll(/\bledger(?:Add|AddLinear|SyncCall)\(([^;]{0,160})/g)) {
      for (const lit of call[1].matchAll(/"([a-z][a-z_]*)"/g)) names.add(lit[1]);
    }
  }
  return names;
}

describe("70357: every reader src/ charges is in LEDGER_READERS, and every listed reader is charged", () => {
  it("the scan finds the charge sites (sanity: the sync tick's two names and the usage check)", () => {
    const found = chargedReaders();
    for (const n of ["sync_tick_steady", "sync_tick_landed", "usage_check", "library_payload"]) expect(found).toContain(n);
  });

  it("no charged reader is missing from the /usage order", () => {
    const listed = new Set<string>(LEDGER_READERS);
    expect([...chargedReaders()].filter((n) => !listed.has(n)).sort()).toEqual([]);
  });

  it("no listed reader is a name nothing charges", () => {
    const found = chargedReaders();
    expect(LEDGER_READERS.filter((n) => !found.has(n))).toEqual([]);
  });

  it("no real reader starts with an underscore, and the reserved ones all do", () => {
    expect(LEDGER_READERS.filter((n) => n.startsWith("_"))).toEqual([]);
    expect(RESERVED_READERS.every((n) => n.startsWith("_"))).toBe(true);
  });
});
