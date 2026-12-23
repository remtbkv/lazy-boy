// Lane 71551, findings 70123-1 and 70532-1 (decided by lane 71590, DECIDED.md Q14: drop the uid
// from the console lines and file isolation events without it). /privacy says "Errors the server
// runs into are logged by page and message, with no account's ID." A refused store open printed
// the asking account's uid (db.ts `[store] refused ${dbName} for ${uid}`), and the isolation event
// it records printed it too (isolation.ts `[isolation] ${code} uid=${uid}`) and filed its
// client_metrics row under it (`meta` "<code>|<uid>", `user_id` the uid). Here neither the console
// nor the row carries the uid, the row is still written, and the hourly health check still turns
// red on it. Real db.ts, real isolation.ts, the real health route, over the throwaway files
// tests/setup.ts and useUserFiles() name; afterResponse() queues its tasks until drainAfter().
import { copyFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const pending = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock("@/lib/after-response", () => ({
  afterResponse: (task: () => Promise<unknown>) => void pending.tasks.push(task),
}));
async function drainAfter() {
  while (pending.tasks.length) await Promise.all(pending.tasks.splice(0).map((t) => t().catch(() => {})));
}

import { GET } from "@/app/api/cron/health/route";
import { forUserAt, meterFlush, setBudgetMode, StoreRefusedError } from "@/lib/db";
import { rawClient, resetStore } from "./adversarial/helpers";
import { FAR } from "./isolation/harness";
import { A, B, seedUser, useUserFiles } from "./isolation/user-dbs";
import { ownerStore } from "./owner-store";
import { setAppMeta } from "@/lib/app-db";
import { seedAdmin } from "./lane71710-admin-seed";

let dir = "";
beforeAll(async () => {
  dir = useUserFiles();
  await seedUser(forUserAt(A, "src"), "A");
  await drainAfter();
}, 60_000);

const fileOf = (db: string) => path.join(dir, `${db}.db`);

let logged: string[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Every isolation row in client_metrics, as `meta/user_id`. */
async function isolationRows(): Promise<string[]> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  const r = await c.execute("SELECT meta, user_id FROM client_metrics WHERE event = 'isolation' ORDER BY id");
  c.close();
  return r.rows.map((x) => `${x.meta}/${x.user_id}`);
}

const H = 3_600_000;
// Every health input measurable and healthy (tests/lane71245-health-isolation-window.test.ts).
async function healthy(): Promise<void> {
  // Lane 71710 (converge): production's health reads the admin's row, token and last step from the app
  // database and the daily stamp from app_meta.daily_at; seedAdmin also clears the events table.
  await seedAdmin();
  await setAppMeta("daily_at", String(Date.now() - H));
  await ownerStore().setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: FAR });
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync', ?)", args: [new Date().toISOString()] });
  await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - H, ahead: false }));
  // The daily convention check's last result, and both pingers a minute ago (lane 71789, 71784 F5/F6).
  await ownerStore().setHealthMark("played_at_convention", JSON.stringify({ inverted: false, at: new Date(Date.now() - H).toISOString() }));
  await setAppMeta("tick_at:zenbook", String(Date.now() - 60_000));
  await setAppMeta("tick_at:ext", String(Date.now() - 60_000));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
}
const health = async () => {
  const res = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
  return { status: res.status, body: await res.json() };
};

describe("lane 71551: no account's ID in a refused open's log line or its isolation event (70123-1, 70532-1)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    await resetStore();
  }, 60_000);

  it("owner-mismatch: the console lines name neither uid, and the isolation row is filed with code only", async () => {
    copyFileSync(fileOf("src"), fileOf("om"));
    await expect(forUserAt(B, "om").searchHistory("")).rejects.toMatchObject({ code: "owner-mismatch" });
    await drainAfter();
    console.log(`71551 owner-mismatch console=${JSON.stringify(logged)} rows=${JSON.stringify(await isolationRows())}`);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(B);
      expect(line).not.toContain(A);
    }
    expect(logged).toContain("[store] refused om: this database belongs to another user");
    expect(logged).toContain("[isolation] owner-mismatch");
    expect(await isolationRows()).toEqual(["owner-mismatch/null"]);
  });

  it("lane 71727 row 1: a refused open of a friend's real database name (lb-u-<uid>) prints no uid", async () => {
    // The names above are the tests' own; production names a friend's database after their uid
    // (deletion.ts userDb), so `[store] refused ${dbName}` printed it.
    const name = `lb-u-${B}`;
    copyFileSync(fileOf("src"), fileOf(name));
    await expect(forUserAt(B, name).searchHistory("")).rejects.toMatchObject({ code: "owner-mismatch" });
    await drainAfter();
    console.log(`71727-1 refused console=${JSON.stringify(logged)}`);
    expect(logged).toContain("[store] refused lb-u-<uid>: this database belongs to another user");
    for (const line of logged) expect(line).not.toMatch(/[a-z2-7]{12}/);
  });

  it("too-new (a refusal with no isolation event): the console line names no uid", async () => {
    copyFileSync(fileOf("src"), fileOf("tn"));
    const c = createClient({ url: `file:${fileOf("tn")}` });
    await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('min_reader', '999')");
    c.close();
    await expect(forUserAt(A, "tn").getLastSync()).rejects.toBeInstanceOf(StoreRefusedError);
    await drainAfter();
    console.log(`71551 too-new console=${JSON.stringify(logged)}`);
    expect(logged).toEqual(["[store] refused tn: updating: the database needs schema 999"]);
    expect(await isolationRows()).toEqual([]);
  });

  it("the health check still turns red on the uid-less isolation row, and green without it", async () => {
    // A first key, so 71765's token-key count (71736 F5) is measured, as health-4a.test.ts does.
    vi.stubEnv("TOKEN_KEYS", `v1:${Buffer.alloc(32).toString("base64")}`);
    await healthy();
    expect(await health()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: [] } });
    copyFileSync(fileOf("src"), fileOf("hc"));
    await expect(forUserAt(B, "hc").setUserTzOffset(60)).rejects.toMatchObject({ code: "owner-mismatch" });
    await drainAfter();
    const rows = await isolationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toContain(B);
    expect(await health()).toEqual({ status: 500, body: { ok: false, reasons: ["isolation"], unchecked: [] } });
  });
});
