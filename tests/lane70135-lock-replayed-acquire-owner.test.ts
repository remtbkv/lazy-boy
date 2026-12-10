// Lane 70135 (finding 70117-1, from lane 70117's audit): acquireLock (src/lib/db.ts) is one INSERT ... ON
// CONFLICT DO UPDATE WHERE <expired> and read `rowsAffected > 0` as "acquired". Every core-store statement
// rides store-fetch's retry ladder, which re-sends the SAME request body after a rejected attempt, a
// per-attempt timeout included (tests/store-fetch.test.ts). When the first attempt ran on the server and
// only its answer was lost, the re-sent statement found this call's own unexpired owner token in the row,
// changed nothing, and acquireLock answered null: Merge/Clean answered "already running" for the whole
// 5-minute TTL behind an owner token nobody held. acquireLock now reads the row back when no row changed
// and answers the owner if the row holds this call's token.
//
// Controls: a single acquire still wins, and a lock another call holds still answers null (the read-back
// must not hand out a lock whose row holds someone else's token).
//
// Real store (tests/setup.ts), no Spotify. The one stub is the owner's client, wrapped so the lock
// statement runs twice and the caller sees the second answer, which is what a replayed request looks
// like from the client's side.
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";

const replay = { on: true, runs: 0 };

// db.ts reads its per-process client map lazily (globalThis.__lbUserClients), so seeding it before the
// first store call hands every statement for `lazyboy` to the wrapper.
beforeAll(() => {
  const real = createClient({ url: process.env.TURSO_DATABASE_URL as string, intMode: "number" });
  const wrapped = new Proxy(real, {
    get(target, prop, recv) {
      if (prop === "execute") {
        return async (stmt: { sql?: string } | string) => {
          const sql = typeof stmt === "string" ? stmt : (stmt.sql ?? "");
          if (replay.on && sql.includes("VALUES (:k, :owner)")) {
            replay.runs++;
            await target.execute(stmt as never); // the attempt whose answer was lost
          }
          return target.execute(stmt as never); // the re-sent request's answer
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  (globalThis as unknown as { __lbUserClients?: Map<string, unknown> }).__lbUserClients = new Map([
    ["lazyboy", wrapped],
  ]);
});

describe("70117-1: a re-sent lock acquire still reports the lock it took", () => {
  it("control: one execution acquires", async () => {
    replay.on = false;
    const owner = await ownerStore().acquireLock("control", 5 * 60 * 1000);
    expect(owner).not.toBeNull();
  });

  it("control: a lock another call holds still answers null", async () => {
    replay.on = false;
    const store = ownerStore();
    const first = await store.acquireLock("clean:p1", 5 * 60 * 1000);
    expect(first).not.toBeNull();
    const second = await store.acquireLock("clean:p1", 5 * 60 * 1000);
    expect(second, "a held lock was handed to a second caller").toBeNull();
    await store.releaseLock("clean:p1", first as string);
    expect(await store.acquireLock("clean:p1", 5 * 60 * 1000)).not.toBeNull();
  });

  it("the acquire whose first answer was lost answers the owner, not null", async () => {
    replay.on = true;
    replay.runs = 0;
    const store = ownerStore();
    const owner = await store.acquireLock("merge:a,b", 5 * 60 * 1000);
    expect(replay.runs).toBe(1);
    // Nobody else ever asked for this lock: the only holder is this call.
    expect(owner, "acquireLock answered 'held' for a lock only this call took").not.toBeNull();
    // The answer is the live owner token: releasing with it frees the lock for the next caller.
    replay.on = false;
    await store.releaseLock("merge:a,b", owner as string);
    expect(await store.acquireLock("merge:a,b", 5 * 60 * 1000)).not.toBeNull();
  });
});
