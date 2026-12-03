// Lane 7951, finding 7806-1 (test from lane 7806, the client components logic audit, extended
// here). Home's history read actions answered an UNAVAILABLE gate (the identity check could not
// run: a store blip) with the same value as an empty answer — `[]` for a day, the strip, the
// all-time list and a search, an empty library for the dock — so the browser could not tell a
// failure from "nothing there": the day showed "No plays recorded here." and was cached (and
// persisted to sessionStorage for older days), the search said "No songs match", and the dock
// sat on "Loading your playlists…" with no Retry. Every caller treats only a REJECTION as a
// failure (den-home `fetchDay(day).then(rows => ok, () => failed)`, the search's `.catch`,
// extendDays' `catch`, DockLoader's `.then(setData, () => setFailed(true))`), so the reads now
// throw RetryableAuthError on an unavailable gate, and still answer a signed-out caller with
// nothing.
//
// Real chain: history-actions.ts, require-user.ts, session-gate.ts, db.ts over the throwaway
// store, lib/home-recovery.ts, dock-loader.tsx. Stubbed: auth() (a session the identity check
// could not confirm, the owner's, or none), the Next server shims history-actions imports, and
// React's hooks for DockLoader (called as a function; the repo has no DOM test environment).
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ gate: "unavailable" as "unavailable" | "allowed" | "signedout" }));
// DockLoader's hooks, by call order within one render: a slot per hook, kept across renders.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], i: 0, runEffects: true }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const i = hooks.i++;
      if (!(i in hooks.slots)) hooks.slots[i] = init;
      const set = (v: unknown) => {
        hooks.slots[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(hooks.slots[i]) : v;
      };
      return [hooks.slots[i], set];
    },
    useRef: (init: unknown) => {
      const i = hooks.i++;
      if (!(i in hooks.slots)) hooks.slots[i] = { current: init };
      return hooks.slots[i];
    },
    useEffect: (fn: () => void | (() => void)) => {
      if (hooks.runEffects) fn();
    },
  };
});
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => { throw new Error("redirect"); } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({
  auth: async () =>
    state.gate === "unavailable"
      ? { idUnavailable: true, expires: "2099-01-01" }
      : state.gate === "allowed"
        ? { user: {}, uid: process.env.OWNER_UID, admin: true, expires: "2099-01-01" }
        : null,
}));
vi.mock("@/lib/session", () => ({ getSpotify: async () => ({}) }));

const { dayTracksAction, dailyStatsAction, dockDataAction, searchPlaysAction, allTimePlaysAction } = await import(
  "@/app/(app)/history-actions"
);
const { settleDayFetch } = await import("@/lib/home-recovery");
const { DockLoader } = await import("@/app/(app)/home/dock-loader");

type Rows = Awaited<ReturnType<typeof dayTracksAction>>;

// den-home.tsx fetchDay + select(): a day lands in the visit's cache (and sessionStorage) only on
// a fulfilled answer; the click settles through settleDayFetch, restoring the previous day on a
// rejection.
async function selectDay(day: string, cache: Map<string, Rows>) {
  const fetchDay = (d: string) =>
    (d === "all" ? allTimePlaysAction() : dayTracksAction(d)).then((rows) => {
      cache.set(d, rows);
      return rows;
    });
  return fetchDay(day).then(
    (rows) => settleDayFetch(1, 1, "2026-11-29", { ok: true, rows }),
    () => settleDayFetch(1, 1, "2026-11-29", { ok: false }),
  );
}
// den-home.tsx search fallback: `.then(rows => failed: false).catch(() => failed: true)`.
async function searchFallback(q: string) {
  return searchPlaysAction(q).then(
    (rows) => ({ rows, failed: false }),
    () => ({ rows: [] as Rows, failed: true }),
  );
}
// den-home.tsx extendDays: a rejection clears the memo and reports false; an empty answer reports
// false too but stays memoized for a minute, so only the rejection lets the next press retry.
async function stripLoad() {
  return dailyStatsAction(100000).then(
    (all) => ({ failed: false, all }),
    () => ({ failed: true, all: [] }),
  );
}

type DockProps = { playlists: unknown[]; loadFailed: boolean; onRetry?: () => void };
function renderDock(runEffects: boolean): DockProps {
  hooks.i = 0;
  hooks.runEffects = runEffects;
  return (DockLoader() as unknown as { props: DockProps }).props;
}
// DockLoader's hook order: data, failed, alive, loading. Wait for the load in flight to settle.
async function dockSettled() {
  await vi.waitFor(() => expect((hooks.slots[3] as { current: boolean }).current).toBe(false));
}

beforeEach(() => {
  state.gate = "unavailable";
  hooks.slots = [];
  hooks.i = 0;
});

describe("Home's history reads on an unavailable gate (7806-1)", () => {
  it("control: an allowed gate over an empty store reads as empty, not failed", async () => {
    state.gate = "allowed";
    const cache = new Map<string, Rows>();
    expect(await selectDay("2026-11-20", cache)).toEqual({ kind: "show", rows: [] });
    expect(cache.get("2026-11-20")).toEqual([]);
    expect(await selectDay("all", cache)).toEqual({ kind: "show", rows: [] });
    expect(await searchFallback("song")).toEqual({ rows: [], failed: false });
    expect((await stripLoad()).failed).toBe(false);
    renderDock(true);
    await dockSettled();
    const dock = renderDock(false);
    expect(dock.loadFailed).toBe(false);
    expect(dock.playlists).toEqual([]);
  });

  it("control: a signed-out caller still gets empty answers, not a rejection", async () => {
    state.gate = "signedout";
    expect(await dayTracksAction("2026-11-20")).toEqual([]);
    expect(await dailyStatsAction(14)).toEqual([]);
    expect(await allTimePlaysAction()).toEqual([]);
    expect(await searchPlaysAction("song")).toEqual([]);
    expect(await dockDataAction()).toEqual({ playlists: [], backupPref: false, syncedAt: null });
  });

  it("each read action rejects with the retryable auth error instead of answering empty", async () => {
    for (const call of [
      () => dayTracksAction("2026-11-20"),
      () => dailyStatsAction(14),
      () => allTimePlaysAction(),
      () => searchPlaysAction("song"),
      () => dockDataAction(),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: "RetryableAuthError" });
    }
  });

  it("a day fetch puts the previous day back (restore + toast) and caches nothing", async () => {
    const cache = new Map<string, Rows>();
    expect(await selectDay("2026-11-20", cache)).toEqual({ kind: "restore", selected: "2026-11-29" });
    expect(await selectDay("all", cache)).toEqual({ kind: "restore", selected: "2026-11-29" });
    expect(cache.size).toBe(0);
  });

  it("a search shows its failure text, not 'No songs match'", async () => {
    expect(await searchFallback("song")).toEqual({ rows: [], failed: true });
  });

  it("the strip's whole-history load fails, so its memo is cleared for the next press", async () => {
    expect((await stripLoad()).failed).toBe(true);
  });

  it("the dock counts the library load as failed (its Retry shows), and Retry loads it once the gate is back", async () => {
    renderDock(true);
    await dockSettled();
    const failed = renderDock(false);
    // dock.tsx: `playlists.length === 0 && loadFailed` shows "Couldn't load your playlists. Retry"
    // instead of "Loading your playlists…".
    expect(failed.loadFailed).toBe(true);
    expect(failed.playlists).toEqual([]);
    expect(typeof failed.onRetry).toBe("function");

    state.gate = "allowed";
    failed.onRetry!();
    await dockSettled();
    expect(renderDock(false).loadFailed).toBe(false);
  });
});
