// Lane 71726: the background recount of unique songs that a /playlists render kicks
// (getUniqueSongCount -> kickUniqueRecompute, db.ts) charges its usage_ledger row although the
// page's response goes out before the recount runs. Real db.ts on the test store; Next's real
// after() (tests/lane71726-vercel-after.ts); the ledger is read the moment the function freezes,
// which on Vercel is once every waitUntil promise has settled.
//
// The bug: the kick was a bare `void recomputeUniqueSongCount(u)`, which nothing holds. Its
// ledger row is an afterResponse() made only after the scan, once the reply is out: with no
// after() queue open by then (or one already drained), the row never reached the store.
import { afterAll, expect, it, vi } from "vitest";
import { vercelRequest } from "./lane71726-vercel-after";

await vi.hoisted(async () => {
  // What Next's node runtime installs before any of its request stores load.
  const { AsyncLocalStorage } = await import("node:async_hooks");
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
});

// The stores are remote in production (Turso, the Zenbook): every statement is a round trip, so
// the recount reaches its ledger call after the reply is out. A local file answers within the
// same turn, before the reply; 40 ms per statement puts the order back as production has it.
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  const remote = (c: object) =>
    new Proxy(c, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== "function") return v;
        if (k !== "execute" && k !== "batch") return v.bind(t);
        return async (...a: unknown[]) => {
          await new Promise((r) => setTimeout(r, 40));
          return v.apply(t, a);
        };
      },
    });
  return { ...real, createClient: (...a: Parameters<typeof real.createClient>) => remote(real.createClient(...a)) };
});

const { ownerStore } = await import("./owner-store");
const owner = ownerStore();
// The test's own reads, at local speed: the ledger as it stands the moment the function freezes.
const { createClient } = await vi.importActual<typeof import("@libsql/client")>("@libsql/client");
const raw = createClient({ url: process.env.TURSO_DATABASE_URL!, intMode: "number" });
afterAll(() => raw.close());

async function charged(): Promise<number> {
  try {
    const r = await raw.execute("SELECT coalesce(sum(calls), 0) AS n FROM usage_ledger WHERE reader = 'unique_song_count'");
    return Number(r.rows[0].n);
  } catch {
    return 0; // the table is created on the telemetry client's first use
  }
}

it("a render's stale unique-song count: the recount's ledger row lands before the function freezes", async () => {
  // A stored count whose library marker has moved on: the read serves it and kicks a recount.
  // Outside a request the recount charges at once; wait for that row so it is not counted below.
  await owner.recomputeUniqueSongCount();
  for (let i = 0; i < 100 && (await charged()) === 0; i++) await new Promise((r) => setTimeout(r, 20));
  const before = await charged();
  expect(before).toBe(1);
  await raw.execute(`UPDATE meta SET value = '{"n":7,"seq":"stale"}' WHERE key = 'unique_song_count'`);

  const req = vercelRequest();
  const n = await req.run(async () => {
    // The page gate's CPU-meter callback, with nothing due (lib/budget/request-meter.ts).
    const { after } = await import("next/server");
    after(async () => {});
    return owner.getUniqueSongCount();
  });
  expect(n).toBe(7); // served from the stored count; the recount is for the next render

  await req.respondAndFreeze();
  expect(await charged()).toBe(before + 1);
});
