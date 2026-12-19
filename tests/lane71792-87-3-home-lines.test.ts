// Lane 71792, finding 71787-3, the browser's half: Home's rate-limit line and capture warning were
// rendered once by the server and never moved. Now SyncOnLoad hands each /api/sync reply to
// lib/home-status.ts, and HomeNotices' hook (useHomeLines) follows it: the rate-limit line goes when
// its cooldown runs out, and a cooldown or a capture stop that starts while the tab is open shows.
// The server's half is tests/lane71792-87-3-sync-reply-status.test.ts.
//
// The REAL hook and the REAL SyncOnLoad run under react-dom against a stub document (a probe
// component renders nothing). Stubbed: fetch, the uid.
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureHealth } from "@/lib/capture-health";

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { homeLines, noteStatusReply, latestHomeStatus } = await import("@/lib/home-status");
const { useHomeLines } = await import("@/app/(app)/home/home-notices");
const { SyncOnLoad } = await import("@/components/sync-on-load");

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const healthy: CaptureHealth = { ok: true, staleForMs: MIN, reason: null };
const stale: CaptureHealth = { ok: false, staleForMs: 45 * MIN, reason: "stale" };

let root: Root;
let doc: EventTarget & { visibilityState: string };
let view: ReturnType<typeof homeLines>;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

function Probe({ status, renderedAt }: { status: Parameters<typeof homeLines>[0]; renderedAt: number }) {
  const v = useHomeLines(status, renderedAt);
  useEffect(() => {
    view = v;
  });
  return null;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date", "setTimeout", "clearTimeout"] });
  doc = Object.defineProperties(new EventTarget(), {
    visibilityState: { value: "visible", writable: true },
    activeElement: { value: null },
    body: { value: null },
  }) as typeof doc;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {}, addEventListener: () => {}, removeEventListener: () => {} });
  const container = { nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", addEventListener: () => {}, removeEventListener: () => {} } as unknown as Element;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const mount = (status: Parameters<typeof homeLines>[0], renderedAt = T0) =>
  act(async () => root.render(createElement(Probe, { status, renderedAt })));

describe("71787-3: homeLines (known answers)", () => {
  it("a cooldown ahead of now shows the rate-limit line and holds the capture line back", () => {
    expect(homeLines({ health: stale, rpCooldownUntil: T0 + MIN }, T0)).toEqual({ until: T0 + MIN, health: null });
  });
  it("a cooldown already over shows no rate-limit line and the capture line as it is", () => {
    expect(homeLines({ health: stale, rpCooldownUntil: T0 - 1 }, T0)).toEqual({ until: 0, health: stale });
    expect(homeLines({ health: healthy, rpCooldownUntil: 0 }, T0)).toEqual({ until: 0, health: healthy });
  });
});

describe("71787-3: noteStatusReply keeps only a well-formed status", () => {
  it("ignores a reply without one (freeze, an error, an older deployment) and a malformed one", () => {
    noteStatusReply({ capture: { health: healthy, rpCooldownUntil: 5 } });
    noteStatusReply(null);
    noteStatusReply({ ok: true, skipped: "freeze" });
    noteStatusReply({ capture: null });
    noteStatusReply({ capture: { health: { ok: "yes" }, rpCooldownUntil: 9 } });
    noteStatusReply({ capture: { health: healthy, rpCooldownUntil: "9" } });
    expect(latestHomeStatus()).toEqual({ health: healthy, rpCooldownUntil: 5 });
  });
});

describe("71787-3: useHomeLines follows the cooldown's end and each reply", () => {
  it("the first render is the server's (its clock), so it matches the server's markup", async () => {
    // Rendered on the server 1 s before the cooldown ended; hydrated after it.
    vi.setSystemTime(T0 + 5_000);
    await mount({ health: stale, rpCooldownUntil: T0 + 1_000 }, T0);
    expect(view.until).toBe(T0 + 1_000);
  });

  it("the rate-limit line goes when its cooldown runs out, and the capture line it held back shows", async () => {
    await mount({ health: stale, rpCooldownUntil: T0 + 30 * MIN });
    expect(view).toEqual({ until: T0 + 30 * MIN, health: null });
    await pass(30 * MIN + 100);
    expect(view).toEqual({ until: 0, health: stale });
  });

  it("a cooldown that begins while the tab is open shows on the next reply", async () => {
    await mount({ health: healthy, rpCooldownUntil: 0 });
    expect(view.until).toBe(0);
    await act(async () => noteStatusReply({ capture: { health: healthy, rpCooldownUntil: T0 + 20 * MIN } }));
    expect(view.until).toBe(T0 + 20 * MIN);
  });

  it("a capture warning clears when a reply says capture is healthy again", async () => {
    await mount({ health: stale, rpCooldownUntil: 0 });
    expect(view.health).toEqual(stale);
    await act(async () => noteStatusReply({ capture: { health: healthy, rpCooldownUntil: 0 } }));
    expect(view.health).toEqual(healthy);
  });
});

describe("71787-3: SyncOnLoad hands each /api/sync reply to home-status", () => {
  it("the load's reply reaches latestHomeStatus", async () => {
    const until = T0 + 7 * MIN;
    vi.stubGlobal("fetch", async () => Response.json({ ok: true, ran: false, intervalMs: 120_000, capture: { health: stale, rpCooldownUntil: until } }));
    await act(async () => root.render(createElement(SyncOnLoad)));
    await pass(0);
    expect(latestHomeStatus()).toEqual({ health: stale, rpCooldownUntil: until });
  });
});
