// Lane 70207 (finding 70155-11): a tab that finds the browser signed in as someone else calls
// leaveForAnotherUser, which clears the previous user's storage and reloads. The reload's pagehide
// flushed the metrics collector's buffer, which still held the previous user's breadcrumbs (Home's
// handoff verdict names the song: handoff.ts `id=` and `pred=`), and the beacon carried the cookie
// that now names the new user, so /api/metrics filed user A's track ids under user B. The switch
// now discards the buffer before the reload, so that pagehide sends nothing; a normal pagehide
// still flushes the buffer (the control). Latent on main: signups are owner-only.
//
// Real: metrics-client.ts, user-storage.ts, handoff.ts's beacon meta. Stubbed: web-vitals, the
// PerformanceObserver, document/window listeners, storage, navigator.sendBeacon, location.reload
// (which fires the pagehide listeners, as a real reload does). Ported from the audit's
// lane70155-metrics-user-switch.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("web-vitals", () => ({
  onCLS: () => {},
  onFCP: () => {},
  onINP: () => {},
  onLCP: () => {},
  onTTFB: () => {},
}));

const state = vi.hoisted(() => ({
  beacons: [] as string[],
  listeners: new Map<string, ((e?: unknown) => void)[]>(),
}));

function storage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const on = (t: string, fn: (e?: unknown) => void) =>
  state.listeners.set(t, [...(state.listeners.get(t) ?? []), fn]);
const fire = (t: string) => {
  for (const fn of state.listeners.get(t) ?? []) fn({});
};

beforeEach(() => {
  state.beacons = [];
  state.listeners = new Map();
  vi.resetModules(); // the collector's `started` flag and buffer are module state
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: on });
  vi.stubGlobal("window", { addEventListener: on });
  vi.stubGlobal("PerformanceObserver", class { observe() {} });
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("location", { origin: "https://app.test", reload: () => fire("pagehide") });
  vi.stubGlobal("navigator", {
    sendBeacon: (_u: string, b: Blob) => {
      void b.text().then((t) => state.beacons.push(t));
      return true;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("lane 70207: leaveForAnotherUser drops the metrics buffer before it reloads (70155-11)", () => {
  it("the reload leaveForAnotherUser starts sends no beacon, so none names the previous user's song", async () => {
    const { startMetrics, setPage, recordAppEvent } = await import("@/lib/metrics-client");
    const { handoffBeaconMeta } = await import("@/lib/handoff");
    const { leaveForAnotherUser } = await import("@/lib/user-storage");
    startMetrics();
    setPage("/home");
    // User A's Home records its verdict on a finished song.
    const meta = handoffBeaconMeta(
      "played",
      { id: "trackOfUserA", seenAt: Date.now() - 200_000, maxProgress: 190_000, durationMs: 200_000, privateSession: false },
      { ran: 200_000, endedAt: Date.now(), pred: "earlierTrackOfUserA", now: Date.now(), vsEndMs: 0 },
    );
    recordAppEvent("handoff", meta, 0);
    // The now-playing poll finds the cookie names user B.
    leaveForAnotherUser("userAuserAus");
    await new Promise((r) => setTimeout(r, 10));
    const lines = state.beacons.join("\n").split("\n").filter(Boolean);
    console.log(`lane70207 beacon lines sent by the switch's reload: ${lines.length} (want 0): ${lines.join(" ")}`);
    expect(lines.join("\n")).not.toContain("trackOfUserA");
    expect(lines).toEqual([]);
  });

  it("control: a normal pagehide (same user) still flushes the breadcrumb", async () => {
    const { startMetrics, setPage, recordAppEvent } = await import("@/lib/metrics-client");
    startMetrics();
    setPage("/home");
    recordAppEvent("handoff", "played|id=trackOfUserA", 0);
    fire("pagehide");
    await new Promise((r) => setTimeout(r, 10));
    expect(state.beacons.join("\n")).toContain("trackOfUserA");
  });
});
