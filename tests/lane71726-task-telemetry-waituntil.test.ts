// Lane 71726: a background task's telemetry rows land although the reply that started it went out
// first. /api/playlists/sync (the library scan) and startCleanAction (Clean's reconcile) start a
// task in the registry and keep the function alive with after(); the task's work writes its rows
// with afterResponse(), as the Spotify client's api_log row and db.ts's ledger rows do. On Next's
// real after() (tests/lane71726-vercel-after.ts), with the telemetry store answering in 300 ms
// and a row still in flight when every waitUntil promise has settled lost, as on Vercel.
//
// The bug: both handed after() the task's PROMISE (`after(taskDone(id))`), which only waitUntil
// holds. A row the task writes after the reply is an after(fn) added once the callback queue
// drained: it runs, but no waitUntil promise waits for it. Its last rows were lost.
import { beforeEach, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";
import { afterResponse } from "@/lib/after-response";
import { runTask } from "@/lib/tasks/registry";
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

/** A task's work: Spotify calls, then the last one's api_log row, written once the reply is out. */
const work = (row: string) => async () => {
  await new Promise((r) => setTimeout(r, 20));
  afterResponse(() => tel.write(row));
};

/** The CPU meter's after() callback, registered before the reply by the real user gates, with
 *  nothing due: it ends at once, so the queue drains before the task's write. */
async function meterCallback() {
  const { after } = await import("next/server");
  after(async () => {});
}

vi.mock("@/lib/require-user", () => ({
  requireRouteUser: async () => {
    await meterCallback();
    return { uid: UID, admin: true };
  },
  requireActionUser: async () => {
    await meterCallback();
    return { uid: UID, admin: true };
  },
}));
vi.mock("@/lib/auth", () => {
  const t = async () => ({ uid: UID, accessToken: "t" });
  return { signIn: async () => {}, signOut: async () => {}, readSpotifyAccessToken: t, getValidAccessTokenFor: t };
});
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/playlists-sync", async () => {
  const { runTask } = await import("@/lib/tasks/registry");
  return { startLibrarySync: async () => ({ taskId: runTask("library-sync", work("api_log library scan"), UID as never).id }) };
});
vi.mock("@/lib/clean/run", () => ({
  cleanPhase1: async () => ({ result: { unique: false, id: "pl-new", name: "Cleaned", kept: 1, removed: 1 }, ctx: { backupId: null } }),
  reconcileClean: work("api_log clean reconcile"),
}));
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  forUser: () => ({
    acquireLock: async () => "lock",
    releaseLock: async () => {},
    getCleanBackupPref: async () => false,
    getMeId: async () => "me",
    upsertStoredPlaylist: async () => {},
  }),
}));

beforeEach(() => {
  tel.rows.length = 0;
  box.req = vercelRequest();
});

it("the registry runs a task's work and its row lands when nothing has to outlive a reply (control)", async () => {
  const t = runTask("control", work("control row"), UID as never);
  expect(t.id).toBeTruthy();
  await new Promise((r) => setTimeout(r, 400));
  expect(tel.rows).toEqual(["control row"]);
});

it("/api/playlists/sync: the library scan's last api_log row lands before the function freezes", async () => {
  const { POST } = await import("@/app/api/playlists/sync/route");
  const res = await box.req.run(() => POST(pagePost("/api/playlists/sync", UID)));
  expect(await res.json()).toMatchObject({ ok: true, taskId: expect.any(String) });
  expect(tel.rows).toEqual([]); // the reply went out first

  await box.req.respondAndFreeze();
  await new Promise((r) => setTimeout(r, 600)); // a write the freeze cut off would finish here, too late
  expect(tel.rows).toEqual(["api_log library scan"]);
});

it("startCleanAction: the reconcile's last api_log row lands before the function freezes", async () => {
  const { startCleanAction } = await import("@/app/(app)/actions");
  const out = await box.req.run(() => startCleanAction(UID, "pl-old", false));
  expect(out).toMatchObject({ ok: true, removed: 1, taskId: expect.any(String) });
  expect(tel.rows).toEqual([]); // the reply went out first

  await box.req.respondAndFreeze();
  await new Promise((r) => setTimeout(r, 600));
  expect(tel.rows).toEqual(["api_log clean reconcile"]);
});
