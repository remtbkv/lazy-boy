// Lane 71801, audit 71800 finding 5: store-fetch re-sends a request whose attempt timed out
// (store-fetch.ts, any rejected fetch), and a timed-out attempt may have run. The two compare-and-set
// lock writers, db.ts acquireLock (a user's `lock:<name>`, e.g. clean:<playlist>) and app-db.ts
// acquireAppLock (`lock:daily`, a user's refresh lock), took the lock on the first send and then read
// their own fresh owner token as someone else's on the re-send: they answered null and nobody released
// the lock until its TTL (15 minutes for lock:daily). The upsert now also matches a row already holding
// this call's own token, so the re-send is idempotent. A lock held by anyone else is still refused.
//
// The re-send is simulated at the client: the lock statement runs once (it commits, its answer is
// lost) and again with the same arguments, whose answer the caller gets.
import type { Client, InStatement } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";
import { acquireAppLock, releaseAppLock } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { A, useUserFiles } from "./isolation/user-dbs";

beforeAll(() => {
  useUserFiles();
});

const sqlOf = (s: InStatement) => (typeof s === "string" ? s : s.sql);

/** Run each statement whose text matches `re` twice, answering with the second run's result. */
function resendMatching(c: Client, re: RegExp): () => void {
  const execute = c.execute.bind(c) as (s: InStatement) => ReturnType<Client["execute"]>;
  (c as { execute: unknown }).execute = async (s: InStatement) => {
    if (!re.test(sqlOf(s))) return execute(s);
    await execute(s);
    return execute(s);
  };
  return () => {
    (c as { execute: unknown }).execute = execute;
  };
}

describe("71800-5: a lock write re-sent after a timeout still holds the lock it took", () => {
  it("db.ts acquireLock", async () => {
    const store = forUserAt(A, "l1");
    await store.getLastSync();
    const c = (globalThis as unknown as { __lbUserClients: Map<string, Client> }).__lbUserClients.get("l1") as Client;
    const restore = resendMatching(c, /INSERT INTO meta \(key, value\) VALUES \(:k, :owner\)/);
    const owner = await store.acquireLock("clean:p1", 60_000);
    restore();
    expect(owner).not.toBeNull();
    const stored = await c.execute({ sql: "SELECT value FROM meta WHERE key = 'lock:clean:p1'", args: [] });
    expect(String(stored.rows[0].value)).toBe(owner);
    // Anyone else is still refused while it is held.
    expect(await store.acquireLock("clean:p1", 60_000)).toBeNull();
  });

  it("app-db.ts acquireAppLock", async () => {
    // Open the app database once, then take its client.
    const warm = await acquireAppLock("lock:spotify_refresh:aaaaaaaaaaaa", 1_000);
    expect(warm).not.toBeNull();
    await releaseAppLock("lock:spotify_refresh:aaaaaaaaaaaa", warm!);
    const c = await (globalThis as unknown as { __lbAppDb: { ready: Promise<Client> } }).__lbAppDb.ready;
    const restore = resendMatching(c, /INSERT INTO app_meta \(key, value\) VALUES \(:k, :owner\)/);
    const owner = await acquireAppLock("lock:daily", 60_000);
    restore();
    expect(owner).not.toBeNull();
    expect(await acquireAppLock("lock:daily", 60_000)).toBeNull();
    await releaseAppLock("lock:daily", owner!);
    expect(await acquireAppLock("lock:daily", 60_000)).not.toBeNull();
  });
});
