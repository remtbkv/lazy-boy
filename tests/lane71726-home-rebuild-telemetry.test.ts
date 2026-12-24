// Lane 71726: Home's render with no stored payload reads inline and kicks a payload rebuild; the
// rebuild's ledger rows (readDailyStats' day_strip and readPlaysByDay's day_plays, both
// afterResponse() in db.ts) land although the page's response goes out before the rebuild ends.
// On Next's real after() (tests/lane71726-vercel-after.ts), the telemetry store answering in
// 300 ms, and a row still in flight once every waitUntil promise has settled lost, as on Vercel.
//
// The bug: the kick was a bare `void store.rebuildHomePayload()`, which nothing holds. Its rows
// come after its reads, once the reply is out: with the queue drained, nothing waited for them.
import { beforeEach, expect, it, vi } from "vitest";
import { afterResponse } from "@/lib/after-response";
import { slowTelemetry, vercelRequest, type VercelRequest } from "./lane71726-vercel-after";

const w = vi.hoisted(async () => {
  // What Next's node runtime installs before any of its request stores load.
  const { AsyncLocalStorage } = await import("node:async_hooks");
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
  return { req: null as unknown as VercelRequest };
});
const box = await w;
const tel = slowTelemetry(() => box.req, 300);
const UID = "aaaaaaaaaaaa";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

vi.mock("@/lib/require-user", () => ({
  requirePageUser: async () => {
    // The page gate's CPU-meter callback, with nothing due (lib/budget/request-meter.ts).
    const { after } = await import("next/server");
    after(async () => {});
    return { uid: UID, admin: true };
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { name: "Rem" } }) }));
vi.mock("@/lib/capture-read", () => ({ readCapture: async () => null }));
vi.mock("@/lib/tz", () => ({ cookieTzOffsetMinutes: async () => null, tzOffsetMinutes: async () => 0, tzDayZone: async () => 0 }));
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  forUser: () => ({
    getHomePayload: async () => null,
    getCurrentHomePayload: async () => null,
    getHistoryManifest: async () => null,
    getDailyStats: async () => [],
    getAllTimeStats: async () => ({ plays: 0, songs: 0 }),
    getPlaysByDay: async () => [],
    // Its reads on the remote store, then each read's ledger row in after(), as db.ts writes them.
    rebuildHomePayload: async () => {
      await sleep(20);
      afterResponse(() => tel.write("ledger day_strip"));
      await sleep(20);
      afterResponse(() => tel.write("ledger day_plays"));
    },
  }),
}));

beforeEach(() => {
  tel.rows.length = 0;
  box.req = vercelRequest();
});

it("Home with no stored payload: the rebuild's ledger rows land before the function freezes", async () => {
  const { default: HomePage } = await import("@/app/(app)/home/page");
  const page = await box.req.run(() => HomePage());
  expect(page).toBeTruthy();
  expect(tel.rows).toEqual([]); // the page went out first

  await box.req.respondAndFreeze();
  await sleep(600); // a write the freeze cut off would finish here, too late
  expect([...tel.rows].sort()).toEqual(["ledger day_plays", "ledger day_strip"]);
});
