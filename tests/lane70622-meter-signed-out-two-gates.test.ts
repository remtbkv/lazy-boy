// Lane 70622 (hand mutant Q4 over src/lib/budget/request-meter.ts:101): a request that passes
// two gates and is refused by both (a signed-out visit to an (app) page: the layout's
// requirePageUser and the page's, one request scope) is one record under "-". With `&& uid`
// dropped from `if (cur.uid === "-" && uid) cur.uid = uid;` the second gate writes its null over
// the "-", the row's user is null, and cpu_meter's `user_id TEXT NOT NULL` refuses the whole
// batch, this flush and every one after it while the row stays pending: the meter goes quiet
// and the hourly health check turns red. Real lib code against the throwaway local store
// (tests/setup.ts); Next's request scope is a real AsyncLocalStorage. No Spotify, no network.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as (() => unknown)[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
  };
});

vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));

const { appMeter, meterRequest, meterStart } = await import("@/lib/budget/request-meter");
const { meterFlush } = await import("@/lib/db");
const { rawClient, resetStore } = await import("./adversarial/helpers");

async function drainAfter(): Promise<void> {
  while (hooks.tasks.length) await hooks.tasks.shift()!();
}

beforeEach(async () => {
  hooks.tasks.length = 0;
  await resetStore();
  appMeter.reset(Date.now());
  // As if a trailing flush were already waiting, so drainAfter() does not wait out its minute.
  (globalThis as unknown as { __lbMeter: { trailing: boolean } }).__lbMeter.trailing = true;
}, 60_000);

describe("a request refused by both of its gates", () => {
  it("Q4: is one record under '-', and the flush lands", async () => {
    await hooks.work.run({ route: "/home", isStaticGeneration: false }, async () => {
      meterRequest(meterStart(), null); // the (app) layout's gate: signed out
      meterRequest(meterStart(), null); // the page's gate, the same request: signed out
    });
    await drainAfter();
    const home = appMeter.rows().filter((r) => r.route === "/home");
    expect(home.map((r) => [r.uid, r.invocations])).toEqual([["-", 1]]);
    expect(await appMeter.flush(meterFlush, Date.now())).toBe(true);
    const c = await rawClient();
    const stored = (await c.execute("SELECT user_id, invocations FROM cpu_meter WHERE route = '/home'")).rows;
    expect(stored.map((r) => [r.user_id, r.invocations])).toEqual([["-", 1]]);
  });
});
