// Lane 70147 (finding 8600-1, from lane 8600's review of lane 8596): recordPlays commits the new play and
// its successor's reset to NULL in one batch (lane 8596), then rules them in recomputeSkipFlags after the
// batch, and ran that pass (and the newOnly orphan pass) only when THIS call inserted a play. A call cut
// off in the pass (a store error past store-fetch's retries) left both NULL; its rerun of the same harvest
// inserts nothing, so the pass never ran again and NOT_SKIPPED counted the successor, a skip, as a listen
// until some later call landed a play. recordPlays now reads `skipped, context_type` in its existing window
// read and runs both passes when a non-backfill row there is still NULL.
//
// Controls: the uncut call (the verdict the rerun must match), and two ticks that must keep today's
// zero-pass cost: a steady tick with every verdict ruled, and one whose window holds only a catalog
// (backfill) play, whose NULL verdict is never ruled.
//
// Real store (tests/setup.ts), no Spotify. The store error is a one-shot SQLite trigger, as lane 8596's
// test; the passes are observed by wrapping the store client's execute (as lane 8596's test wraps batch).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InStatement } from "@libsql/client";

let seen: string[] | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c);
      c.execute = ((stmt: InStatement, args?: unknown) => {
        seen?.push(typeof stmt === "string" ? stmt : stmt.sql);
        return (execute as (s: unknown, a?: unknown) => ReturnType<typeof execute>)(stmt, args);
      }) as typeof c.execute;
      return c;
    },
  };
});

import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore, verdicts } from "./adversarial/helpers";

const store = ownerStore();
const D = "2026-12-08";

async function blip(trigger: string, run: () => Promise<unknown>): Promise<string> {
  const c = await rawClient();
  await c.execute(trigger);
  const name = trigger.split(" ")[2];
  let err = "";
  try {
    await run();
  } catch (e) {
    err = String(e);
  } finally {
    await c.execute(`DROP TRIGGER ${name}`);
  }
  return err;
}

/** Which post-batch passes one recordPlays call ran: the newOnly orphan pass and the skip pass. */
async function passesOf(run: () => Promise<unknown>): Promise<{ orphan: boolean; skip: boolean }> {
  seen = [];
  try {
    await run();
    return {
      orphan: seen.some((s) => s.includes("SET ctx_orphan") && s.includes("ctx_orphan IS NULL")),
      skip: seen.some((s) => s.includes("firstPending")),
    };
  } finally {
    seen = null;
  }
}

describe("8600-1: recordPlays reruns the skip pass a cut-off call left undone", () => {
  beforeEach(resetStore);

  // A ends 10:00, C ends 10:10 (200 s songs): C ran in full. B, ending 10:09:30, arrives late: C ran 30 s.
  const A = play("A", `${D}T10:00:00.000Z`, 200_000);
  const B = play("B", `${D}T10:09:30.000Z`, 200_000);
  const C = play("C", `${D}T10:10:00.000Z`, 200_000);
  const want = isSkip(B.playedAt, C.playedAt, 200_000);

  it("control: the uncut call rules C a skip", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    await store.recordPlays([B]);
    expect(want).toBe(1);
    expect((await verdicts())[`C@${C.playedAt}`]).toBe(want);
  });

  it("the rerun after a cut leaves the same verdicts as the uncut call", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([C]);
    expect((await verdicts())[`C@${C.playedAt}`]).toBe(0);
    const err = await blip(
      "CREATE TRIGGER lane70147_skip BEFORE UPDATE OF skipped ON plays WHEN NEW.skipped IS NOT NULL BEGIN SELECT RAISE(ABORT, 'store blip'); END",
      () => store.recordPlays([B]),
    );
    expect(err).toContain("store blip");
    const cut = await verdicts();
    expect(cut[`B@${B.playedAt}`]).toBe(null);
    expect(cut[`C@${C.playedAt}`]).toBe(null);
    // The next tick: recently-played still holds B (and nothing new).
    const added = await store.recordPlays([B]);
    const v = await verdicts();
    console.log(`first call: ${err}; rerun added=${added}; verdicts=${JSON.stringify(v)}; C want=${want}`);
    expect(added).toBe(0);
    expect(v[`B@${B.playedAt}`]).toBe(isSkip(A.playedAt, B.playedAt, 200_000));
    expect(v[`C@${C.playedAt}`]).toBe(want);
  });

  it("control: a steady tick with every verdict ruled runs neither pass", async () => {
    await store.recordPlays([A, B, C]);
    expect(Object.values(await verdicts())).not.toContain(null);
    const ran = await passesOf(() => store.recordPlays([A, B, C]));
    expect(ran).toEqual({ orphan: false, skip: false });
  });

  it("control: a catalog play's NULL verdict in the window runs neither pass", async () => {
    await store.recordPlays([A, C]);
    const c = await rawClient();
    await c.execute({
      sql: "INSERT INTO plays (track_id, played_at, context_type) VALUES ('K', ?, 'backfill')",
      args: [`${D}T10:05:00.000Z`],
    });
    expect((await verdicts())[`K@${D}T10:05:00.000Z`]).toBe(null);
    const ran = await passesOf(() => store.recordPlays([A, C]));
    expect(ran).toEqual({ orphan: false, skip: false });
  });
});
