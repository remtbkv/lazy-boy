// Lane 71754, lane 71738 row 2: a sync's Home payload rebuild re-reads only today and the three
// local days before it and keeps the stored payload's older cards (db.ts windowedDaily). It
// reads the whole strip again when only that can be right: no prior payload of this shape, a
// new offset, a play stored since the prior build that falls before the window (a late insert,
// a sync cut off before its rebuild), or a store with too few days. The daily chores rebuild in
// full. Check (71738's): after each event of a scripted run the windowed payload equals a full
// rebuild; a planted wrong card older than the window survives a windowed rebuild, which is what
// shows the window was the path taken.
//
// The real throwaway store (tests/setup.ts) through the owner's recordPlays; Date is faked.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomePayload, PlayRecord } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T17:00:00.000Z"); // noon in New York (-300)

let n = 0;
/** `count` plays four minutes apart starting at `startIso`, each 200 s long (none skipped). */
function plays(startIso: string, count: number, gapMs = 240_000): PlayRecord[] {
  const t0 = Date.parse(startIso);
  return Array.from({ length: count }, (_, i) => play(`k${n++ % 7}`, new Date(t0 + i * gapMs).toISOString(), 200_000));
}
/** Noon in New York `daysAgo` days before NOW. */
const noonAgo = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

const windowed = () => store.rebuildHomePayload();
const full = () => store.rebuildHomePayload({ full: true });
const strip = (p: HomePayload) => ({ ...p, builtAt: "" });

async function expectWindowedIsFull(): Promise<HomePayload> {
  const w = await windowed();
  const f = await full();
  expect(strip(w)).toEqual(strip(f));
  return f;
}

/** Overwrite one stored card's play count: a value no read of the store would give. */
async function plant(day: string, plays: number) {
  const c = await rawClient();
  const p = JSON.parse(String((await c.execute("SELECT value FROM meta WHERE key = 'home_payload'")).rows[0].value)) as HomePayload;
  const card = p.daily.find((d) => d.day === day);
  expect(card, `card ${day}`).toBeDefined();
  card!.plays = plays;
  await c.execute({ sql: "UPDATE meta SET value = ? WHERE key = 'home_payload'", args: [JSON.stringify(p)] });
}
const cardPlays = (p: HomePayload, day: string) => p.daily.find((d) => d.day === day)?.plays;
const nyDay = (iso: string) => new Date(Date.parse(iso) - 300 * 60_000).toISOString().slice(0, 10);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await resetStore();
  await store.setUserTzOffset(-300);
  // Twenty days, five plays each, from 19 days ago to this morning, in one write (twenty calls
  // passed the 10 s hook limit on a loaded machine).
  const seed: PlayRecord[] = [];
  for (let d = 19; d >= 0; d--) seed.push(...plays(new Date(NOW - d * DAY - 3 * 3_600_000).toISOString(), 5));
  await store.recordPlays(seed);
}, 60_000);
afterEach(() => vi.useRealTimers());

// 60 s a case: each runs several full rebuilds, which passed the 15 s default under load average ~94.
describe("71738 row 2: the Home payload rebuild reads only the days that can change", { timeout: 60_000 }, () => {
  it("the first build (no prior payload) and a sync that lands today's plays: windowed equals full", async () => {
    await windowed();
    await store.recordPlays(plays(noonAgo(0), 2));
    const p = await expectWindowedIsFull();
    expect(p.daily).toHaveLength(14);
    expect(p.maxPlayId).toBeGreaterThan(0);
  });

  it("a card older than the window is kept as stored (the window was the read), and the daily full rebuild replaces it", async () => {
    await full();
    const old = nyDay(noonAgo(8));
    await plant(old, 999);
    await store.recordPlays(plays(noonAgo(0), 1));
    expect(cardPlays(await windowed(), old)).toBe(999);
    // A card inside the window is always read again.
    const inWindow = nyDay(noonAgo(2));
    await plant(inWindow, 999);
    expect(cardPlays(await windowed(), inWindow)).toBe(5);
    expect(cardPlays(await full(), old)).toBe(5);
  });

  it("a late play older than the window: the next rebuild reads everything", async () => {
    await full();
    const old = nyDay(noonAgo(8));
    await plant(old, 999);
    await store.recordPlays(plays(new Date(Date.parse(noonAgo(6)) + 3_600_000).toISOString(), 1));
    const p = await expectWindowedIsFull();
    expect(cardPlays(p, old)).toBe(5);
    expect(cardPlays(p, nyDay(noonAgo(6)))).toBe(6);
  });

  it("a sync cut off before its rebuild, found once its plays have left the window", async () => {
    await full();
    // Plays land two days ago and the rebuild never runs; four days later they are behind the window.
    await store.recordPlays(plays(new Date(Date.parse(noonAgo(2)) + 3_600_000).toISOString(), 3));
    vi.setSystemTime(NOW + 4 * DAY);
    await store.recordPlays(plays(new Date(NOW + 4 * DAY).toISOString(), 1));
    await plant(nyDay(noonAgo(8)), 999);
    const p = await expectWindowedIsFull();
    expect(cardPlays(p, nyDay(noonAgo(2)))).toBe(8);
  });

  it("days roll over with no late play: windowed equals full each day", async () => {
    await full();
    for (let d = 1; d <= 5; d++) {
      vi.setSystemTime(NOW + d * DAY);
      await store.recordPlays(plays(new Date(NOW + d * DAY - 3_600_000).toISOString(), 2));
      await expectWindowedIsFull();
    }
  });

  it("a skip and a back-dated play inside the window: windowed equals full", async () => {
    await full();
    // 30 s after the last play of this morning: a skip.
    await store.recordPlays([play("skip", new Date(NOW - 3 * 3_600_000 + 4 * 240_000 + 30_000).toISOString(), 200_000)]);
    await expectWindowedIsFull();
    // Yesterday, between two stored plays.
    await store.recordPlays([play("mid", new Date(NOW - DAY - 3 * 3_600_000 + 120_000).toISOString(), 200_000)]);
    await expectWindowedIsFull();
  });

  it("a new offset rebuilds in full at it", async () => {
    await full();
    await plant(nyDay(noonAgo(8)), 999);
    await store.setUserTzOffset(-480);
    await store.recordPlays(plays(noonAgo(0), 1));
    const p = await expectWindowedIsFull();
    expect(p.tzOffsetMinutes).toBe(-480);
    expect(p.daily.some((d) => d.plays === 999)).toBe(false);
  });

  it("a store with fewer than 14 days reads everything (the full read's oldest day may be partial)", async () => {
    await resetStore();
    for (const d of [15, 9, 1]) await store.recordPlays(plays(noonAgo(d), 3));
    await full();
    await store.recordPlays(plays(noonAgo(0), 1));
    const p = await expectWindowedIsFull();
    expect(p.daily.length).toBeLessThan(14);
  });

  it("the late-play check reads the rowid range past the build, never the played_at index", async () => {
    const src = readFileSync(path.resolve(__dirname, "../src/lib/db.ts"), "utf8");
    const sql = /const LATE_PLAY_SQL =\s*"([^"]+)"/.exec(src)?.[1];
    expect(sql).toBeDefined();
    await rawClient(); // the schema
    // Its own client, closed after: an EXPLAIN on the shared one left the file locked for the next case.
    const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
    let plan = "";
    try {
      plan = (await c.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args: { built: 1, start: noonAgo(3) } })).rows
        .map((r) => String(r.detail))
        .join(" | ");
    } finally {
      c.close();
    }
    expect(plan).toMatch(/INTEGER PRIMARY KEY \(rowid>\?\)/);
    expect(plan).not.toMatch(/idx_plays_played_at/);
  });

  it("a payload of the old shape (no maxPlayId) is never a base", async () => {
    await full();
    const c = await rawClient();
    await c.execute("UPDATE meta SET value = json_remove(value, '$.maxPlayId') WHERE key = 'home_payload'");
    await plant(nyDay(noonAgo(8)), 999);
    await store.recordPlays(plays(noonAgo(0), 1));
    expect(cardPlays(await windowed(), nyDay(noonAgo(8)))).toBe(5);
  });
});
