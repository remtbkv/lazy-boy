// Lane 70688 (finding 70644-1, copied from lane 70644's audit test): a sign-out clear drops the
// metrics buffer.
// 4101de57 (70155-11) made leaveForAnotherUser drop the collector's buffer before its reload, but
// the two other places a user's browser data is cleared, the Log out form (chrome.tsx onSubmit:
// clearStored + clearThisBrowser, then the logout action's soft navigation to /signed-out) and a
// fetcher's signed-out 401 (clearIfSignedOut), call clearThisBrowser alone. The collector's
// listeners are module-level and outlive the (app) layout, so the buffer, holding user A's handoff
// breadcrumbs (`id=` and `pred=` track ids), is sent by the document's next hide or pagehide under
// whatever cookie the browser holds then. The Log out case calls clearThisBrowser as the form's
// onSubmit does (tests/lane70213-chrome-shell.test.ts runs that onSubmit and pins the call).
//
// Real: metrics-client.ts, user-storage.ts, handoff.ts's beacon meta. Stubbed as in
// tests/lane70207-metrics-user-switch-70155-11.test.ts: web-vitals, PerformanceObserver,
// document/window listeners, storage, navigator.sendBeacon.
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
  vi.resetModules();
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: on });
  vi.stubGlobal("window", { addEventListener: on });
  vi.stubGlobal("PerformanceObserver", class { observe() {} });
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("localStorage", storage());
  // clearIfSignedOut then leaves for sign-in (lane 71786 F4, land 71758).
  vi.stubGlobal("location", { origin: "https://app.test", reload: () => fire("pagehide"), assign: () => {} });
  vi.stubGlobal("navigator", {
    sendBeacon: (_u: string, b: Blob) => {
      void b.text().then((t) => state.beacons.push(t));
      return true;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

async function userAOnHome() {
  const { startMetrics, setPage, recordAppEvent } = await import("@/lib/metrics-client");
  const { handoffBeaconMeta } = await import("@/lib/handoff");
  startMetrics();
  setPage("/home");
  const meta = handoffBeaconMeta(
    "played",
    { id: "trackOfUserA", seenAt: Date.now() - 200_000, maxProgress: 190_000, durationMs: 200_000, privateSession: false },
    { ran: 200_000, endedAt: Date.now(), pred: "earlierTrackOfUserA", now: Date.now(), vsEndMs: 0 },
  );
  recordAppEvent("handoff", meta, 0);
}

async function sentLines() {
  await new Promise((r) => setTimeout(r, 10));
  return state.beacons.join("\n").split("\n").filter(Boolean);
}

describe("lane 70688: a sign-out clear drops user A's breadcrumbs from the metrics buffer (70644-1)", () => {
  it("Log out's clear (clearThisBrowser), then the document's next pagehide: no beacon names A's song", async () => {
    await userAOnHome();
    const { clearThisBrowser } = await import("@/lib/user-storage");
    clearThisBrowser("userAuserAus"); // chrome.tsx Log out onSubmit, before the logout action
    // The logout action soft-navigates to /signed-out; the document stays and so do the
    // collector's listeners. Later the tab closes (or hides) after user B signed in elsewhere.
    fire("pagehide");
    const lines = await sentLines();
    console.log(`lane70688 beacon lines after the sign-out clear: ${lines.length} (want none naming A's song): ${lines.join(" ")}`);
    expect(lines.join("\n")).not.toContain("trackOfUserA");
  });

  it("a fetcher's signed-out 401 (clearIfSignedOut), then a hide: no beacon names A's song", async () => {
    await userAOnHome();
    const { clearIfSignedOut, SIGNED_OUT_HEADER } = await import("@/lib/user-storage");
    clearIfSignedOut({ status: 401, headers: { get: (n: string) => (n === SIGNED_OUT_HEADER ? "1" : null) } }, "userAuserAus");
    fire("pagehide");
    const lines = await sentLines();
    console.log(`lane70688 beacon lines after the 401 clear: ${lines.length}: ${lines.join(" ")}`);
    expect(lines.join("\n")).not.toContain("trackOfUserA");
  });

  it("control: leaveForAnotherUser's reload sends none (4101de57)", async () => {
    await userAOnHome();
    const { leaveForAnotherUser } = await import("@/lib/user-storage");
    leaveForAnotherUser("userAuserAus");
    expect(await sentLines()).toEqual([]);
  });

  it("control: a pagehide with no clear flushes the breadcrumb (the collector's job)", async () => {
    await userAOnHome();
    fire("pagehide");
    expect((await sentLines()).join("\n")).toContain("trackOfUserA");
  });
});
