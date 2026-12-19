// Lane 70284 (findings 70161-1 and 70161-2, from lane 70161's hand mutants H02, H03, H04, H07 and H11 over
// src/lib/sync/history.ts, which the existing suite let through): syncRecentPlays against a scripted Spotify
// and a scripted store (every UserStore method the sync calls is a stub that records its calls), so each case
// pins one decision the real-store tests never isolate.
//
// 70161-1: the window asked for. Spotify keeps only the last 50 plays (GOTCHAS "recently-played only returns
//   the last 50 plays"), so asking for fewer drops every play past that count between two ticks.
// 70161-2: the daily full context pass (CONTEXTS_FULL_CHECK_MS, the `>` against it, the stamp under
//   `if (fullDue)`) and the 4-wide resolve batches. The full pass is a full plays scan (GOTCHAS "Metered
//   stores") and the only reader that re-checks a negative-cached name after 30 days.
//
// No store, no Spotify: getSpotifyCooldownUntil reads the throwaway local file (tests/setup.ts).
import { describe, expect, it } from "vitest";
import { recordRecentPlays } from "@/lib/sync/history";
// Lane 71710: production split main's syncRecentPlays. The cron's step reads recently-played
// (step.ts, after the bucket's cooldown check) and recordRecentPlays records what it read; this
// stands in for the pair.
const syncRecentPlays = async (
  sp: Parameters<typeof recordRecentPlays>[0],
  store: Parameters<typeof recordRecentPlays>[1],
) => ({ added: await recordRecentPlays(sp, store, await sp.recentlyPlayed(50)) });

type FakeSp = Parameters<typeof syncRecentPlays>[0];
type FakeStore = Parameters<typeof syncRecentPlays>[1];

const HOUR = 60 * 60 * 1000;
const item = (id: string, ctx: string | null) => ({
  track: { id, title: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null, durationMs: 180_000 },
  playedAt: `2026-12-09T10:${id.padStart(2, "0")}:00.000Z`,
  contextType: ctx ? "playlist" : null,
  contextUri: ctx,
});

function harness(opts: { recent?: ReturnType<typeof item>[]; fullCheckAt?: number; added?: number; payloadCurrent?: boolean }) {
  const calls = { limit: [] as unknown[], named: [] as string[], full: 0, unseen: 0, stamp: 0, rebuilt: 0 };
  const recent = opts.recent ?? [];
  const sp = {
    recentlyPlayed: async (limit?: number) => {
      calls.limit.push(limit);
      return recent;
    },
    contextName: async (uri: string) => {
      calls.named.push(uri);
      return { name: `Name of ${uri}`, type: "playlist" };
    },
  } as unknown as FakeSp;
  const store = {
    recordPlays: async () => opts.added ?? 0,
    getContextsFullCheckAt: async () => opts.fullCheckAt ?? Date.now() - HOUR,
    unresolvedContextUris: async () => {
      calls.full++;
      return recent.filter((r) => r.contextUri).map((r) => ({ uri: r.contextUri as string, type: "playlist" }));
    },
    unseenContexts: async (c: { uri: string; type: string }[]) => {
      calls.unseen++;
      return c;
    },
    recordContexts: async () => {},
    setContextsFullCheckAt: async () => {
      calls.stamp++;
    },
    // As the real store answers: a landed play raises MAX(plays.id) past the payload's maxPlayId.
    homePayloadCurrent: async () => opts.payloadCurrent ?? (opts.added ?? 0) === 0,
    rebuildHomePayload: async () => {
      calls.rebuilt++;
    },
  } as unknown as FakeStore;
  return { sp, store, calls };
}

describe("70161-1 history.ts: the recently-played window", () => {
  it("asks Spotify for the whole 50-play window it caps at (GOTCHAS: plays past 50 are gone)", async () => {
    const h = harness({});
    await syncRecentPlays(h.sp, h.store);
    expect(h.calls.limit).toEqual([50]);
    // Lane 71710: the call that asks now lives in the cron's step; the stand-in above mirrors it.
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("../src/lib/sync/step.ts", import.meta.url), "utf8")).toContain("sp.recentlyPlayed(50)");
  });
});

describe("70161-2 history.ts: the daily full context pass", () => {
  it("a pass stamped an hour ago: the batch-bounded check runs, no full scan, no new stamp", async () => {
    const h = harness({ recent: [item("1", "spotify:playlist:a")], fullCheckAt: Date.now() - HOUR });
    await syncRecentPlays(h.sp, h.store);
    expect({ full: h.calls.full, unseen: h.calls.unseen, stamp: h.calls.stamp }).toEqual({ full: 0, unseen: 1, stamp: 0 });
  });

  it("a pass stamped 25 hours ago: the full scan runs once and is stamped", async () => {
    const h = harness({ recent: [item("1", "spotify:playlist:a")], fullCheckAt: Date.now() - 25 * HOUR });
    await syncRecentPlays(h.sp, h.store);
    expect({ full: h.calls.full, unseen: h.calls.unseen, stamp: h.calls.stamp }).toEqual({ full: 1, unseen: 0, stamp: 1 });
  });

  it("a store never stamped (0): the full scan runs and is stamped", async () => {
    const h = harness({ recent: [item("1", "spotify:playlist:a")], fullCheckAt: 0 });
    await syncRecentPlays(h.sp, h.store);
    expect({ full: h.calls.full, stamp: h.calls.stamp }).toEqual({ full: 1, stamp: 1 });
  });
});

describe("70161-2 history.ts: resolving names in batches of 4", () => {
  it("nine unseen contexts in one tick: every one is looked up once", async () => {
    const recent = Array.from({ length: 9 }, (_, i) => item(String(i + 1), `spotify:playlist:p${i + 1}`));
    const h = harness({ recent });
    await syncRecentPlays(h.sp, h.store);
    expect([...h.calls.named].sort()).toEqual(recent.map((r) => r.contextUri as string).sort());
  });
});

describe("70161 history.ts: control", () => {
  it("control: a steady tick (no plays, payload current) looks up no name and rebuilds nothing", async () => {
    const h = harness({ added: 0, payloadCurrent: true });
    await syncRecentPlays(h.sp, h.store);
    expect({ named: h.calls.named.length, rebuilt: h.calls.rebuilt }).toEqual({ named: 0, rebuilt: 0 });
  });
});
