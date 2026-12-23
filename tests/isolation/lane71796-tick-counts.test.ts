// Lane 71796 (lane 71780's section 7, A3): the tick's reply to the Zenbook carries the waiting join
// requests, `join` (pending + allowlist_blocked: Rem's push) and `robot` (rem_ok + allowlisted: the
// approver's start), each only above zero, on ticks that ran. A skipped tick, cron-job.org's reply
// and a failed count carry neither, and no count names a request.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { appQueue, runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { EXT, ZEN, memoryStepStore, stubCronSecrets, tickDeps } from "./tick-harness";

const NOW = Date.UTC(2026, 11, 19, 9, 0);
let db: ReturnType<typeof freshAppDb>;
const ADMIN = "adminadminad";
const stores = () => ({ [ADMIN]: memoryStepStore(ADMIN) });

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  // The owner alarm needs the admin and his token row; his step finds no token and moves on.
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
  await db.raw().execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", args: { u: ADMIN } });
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function seed(statuses: string[]) {
  let i = 0;
  for (const status of statuses) {
    const id = `cdefghijklm${"abcdefghijklmnopqrstuvwxyz"[i++]}`;
    await db.raw().execute({
      sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version)
            VALUES (:id, :email, 'Secret Name', :status, 1, 1, 'v1')`,
      args: { id, email: `${id}@example.test`, status },
    });
  }
}

describe("the waiting counts on the Zenbook's reply", () => {
  it("join = pending + allowlist_blocked, robot = rem_ok + allowlisted; closed requests count nowhere", async () => {
    await seed(["pending", "pending", "allowlist_blocked", "rem_ok", "allowlisted", "approved", "claimed", "rejected"]);
    const { deps } = tickDeps({ now: () => NOW, stores: stores() });
    const r = await runTick(deps, ZEN);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, join: 3, robot: 2 });
    const text = JSON.stringify(r.body);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("Secret Name");
  });

  it("nothing waiting: neither key", async () => {
    await seed(["approved", "rejected"]);
    const { deps } = tickDeps({ now: () => NOW, stores: stores() });
    const body = (await runTick(deps, ZEN)).body as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect("join" in body).toBe(false);
    expect("robot" in body).toBe(false);
  });

  it("only robot work: robot and no join", async () => {
    await seed(["rem_ok"]);
    const { deps } = tickDeps({ now: () => NOW, stores: stores() });
    const body = (await runTick(deps, ZEN)).body as Record<string, unknown>;
    expect(body.robot).toBe(1);
    expect("join" in body).toBe(false);
  });

  it("a skipped tick and cron-job.org's reply carry no count", async () => {
    await seed(["pending"]);
    const { deps } = tickDeps({ now: () => NOW, stores: stores() });
    expect((await runTick(deps, ZEN)).body).toMatchObject({ join: 1 });
    const skipped = (await runTick(deps, ZEN)).body as Record<string, unknown>;
    expect(skipped.skipped).toBe("recent tick");
    expect("join" in skipped).toBe(false);
    const { deps: later } = tickDeps({ now: () => NOW + 3_600_000, stores: stores() });
    expect((await runTick(later, EXT)).body).toEqual({ ok: true });
  });

  it("a count the store fails leaves the keys out and the tick answers as before", async () => {
    await seed(["pending"]);
    const queue = { ...appQueue, countOpenRequests: async () => Promise.reject(new Error("store down")) };
    const { deps } = tickDeps({ now: () => NOW, stores: stores(), queue });
    const r = await runTick(deps, ZEN);
    expect(r.status).toBe(200);
    expect("join" in (r.body as Record<string, unknown>)).toBe(false);
  });
});
