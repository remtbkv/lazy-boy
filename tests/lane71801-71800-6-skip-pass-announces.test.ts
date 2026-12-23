// Lane 71801, audit 71800 finding 6: the skip pass announced its write (meta.write_seq, the marker
// every cached read keys off) in a second round trip after its batch. A pass cut between the two left
// committed verdicts unannounced: day lists and counters cached before them kept serving pre-verdict
// rows until the next write moved the marker. With the pass written in batches (finding 1), a cut
// between batches did the same for every batch already committed. Each batch now carries its own bump.
//
// Known answer: the marker reads s when the pass sends its first batch; that batch commits and the
// second is cut, so the marker must read s + 1 (it read s before the fix).
import type { Client, InStatement } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";
import { useUserFiles } from "./isolation/user-dbs";
import { raw, seed, tail } from "./lane71801-store-plans";

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

const sqlOf = (s: InStatement) => (typeof s === "string" ? s : s.sql);
const passSql = (s: InStatement) => /^\s*UPDATE plays SET [\s\S]*WHERE id = \? AND/.test(sqlOf(s));

async function writeSeq(db: string): Promise<number> {
  const c = raw(dir, db);
  try {
    const r = await c.execute("SELECT value FROM meta WHERE key = 'write_seq'");
    return r.rows[0] ? Number(r.rows[0].value) : 0;
  } finally {
    c.close();
  }
}

const clientOf = (db: string) =>
  (globalThis as unknown as { __lbUserClients: Map<string, Client> }).__lbUserClients.get(db) as Client;

describe("71800-6: the skip pass announces each write in the batch that makes it", () => {
  it("a pass cut after its first batch has already moved the marker for that batch", async () => {
    const store = await seed(dir, "w1", "NULL");
    const c = clientOf("w1");
    const batch = c.batch.bind(c);
    let passBatches = 0;
    let atFirst = -1;
    (c as { batch: unknown }).batch = async (ss: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
      if (mode === "write" && ss.some(passSql)) {
        passBatches += 1;
        if (passBatches === 1) atFirst = await writeSeq("w1");
        if (passBatches === 2) throw new Error("cut");
      }
      return batch(ss, mode);
    };
    await expect(store.recordPlays([tail(0)])).rejects.toThrow("cut");
    (c as { batch: unknown }).batch = batch;
    expect(passBatches).toBe(2);
    expect(await writeSeq("w1")).toBe(atFirst + 1);
  }, 120_000);

  it("an uncut pass moves the marker once per batch and sends no bump of its own after them", async () => {
    const store = await seed(dir, "w2", "NULL", 600, 10);
    const c = clientOf("w2");
    const batch = c.batch.bind(c);
    const execute = c.execute.bind(c) as (s: InStatement) => ReturnType<Client["execute"]>;
    let passBatches = 0;
    let atFirst = -1;
    const lateBumps: string[] = [];
    (c as { batch: unknown }).batch = async (ss: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
      if (mode === "write" && ss.some(passSql) && ++passBatches === 1) atFirst = await writeSeq("w2");
      return batch(ss, mode);
    };
    (c as { execute: unknown }).execute = (s: InStatement) => {
      if (passBatches > 0 && /write_seq/.test(sqlOf(s)) && /^\s*INSERT/.test(sqlOf(s))) lateBumps.push(sqlOf(s));
      return execute(s);
    };
    expect(await store.recordPlays([tail(0)])).toBe(1);
    (c as { batch: unknown }).batch = batch;
    (c as { execute: unknown }).execute = execute;
    // 600 pending plays: two batches of at most 480, each with its bump.
    expect(passBatches).toBe(2);
    expect(lateBumps).toEqual([]);
    expect(await writeSeq("w2")).toBe(atFirst + 2);
  }, 120_000);
});
