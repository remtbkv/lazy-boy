// Lane 70218 (finding 70154-3, ported from lane 70154's mutant 13 pin). A local file with no owner
// is provisioned by its first open, which claims it with `INSERT ... ('owner_uid', ?) ON
// CONFLICT(key) DO NOTHING` (src/lib/db.ts, the provisioning batch): a second claimant's insert is
// a no-op, and the open's re-read after the run then refuses it. The suite never let two users
// both read "no owner" and provision one after the other (one process dedups the schema run per
// database while it is in flight), so `DO UPDATE SET value = excluded.value` passed it, and the
// second claimant took over the first one's database. Here B's first read is computed before A's
// open and delivered after it (two instances racing on one file, or one instance whose run
// finished in between), then B's provisioning runs on its own. The control is a lone first open,
// which provisions the file for its user whichever conflict clause the claim uses.
//
// Local files only: a remote database without owner_uid is refused, never provisioned
// (openVerdict's `unprovisioned`). Stubbed: @libsql/client (one read held back), next/server's
// after. Real: db.ts against a throwaway local file.
import { createClient as realCreate } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";

const hold = vi.hoisted(() => ({ armed: false, release: null as null | (() => void), held: null as null | Promise<void> }));
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      c.batch = (async (stmts: Parameters<typeof c.batch>[0], mode?: Parameters<typeof c.batch>[1]) => {
        const first = stmts[0];
        const sql = typeof first === "string" ? first : Array.isArray(first) ? first[0] : first?.sql;
        if (hold.armed && /key IN \('owner_uid'/.test(sql ?? "")) {
          hold.armed = false;
          const out = await batch(stmts, mode); // read now: no owner yet
          await hold.held; // delivered after A's open
          return out;
        }
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});
vi.mock("next/server", () => ({ after: () => {} }));

import { forUserAt } from "@/lib/db";
import { A, B, playlistOf, useUserFiles } from "./user-dbs";

async function unownedFile(name: string): Promise<string> {
  const url = (process.env.STORE_URL_TEMPLATE as string).replaceAll("{db}", name);
  const pre = realCreate({ url });
  await pre.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  pre.close();
  return url;
}

async function ownerOf(url: string): Promise<string> {
  const c = realCreate({ url });
  const owner = await c.execute("SELECT value FROM meta WHERE key = 'owner_uid'");
  c.close();
  return String(owner.rows[0]?.value);
}

describe("first opens of an unowned local file", () => {
  it("control: a lone first open provisions the file for its user", async () => {
    useUserFiles();
    const url = await unownedFile("lone");
    const a = forUserAt(A, "lone");
    await a.storePlaylists([playlistOf("A")], "A-only-me");
    expect(await ownerOf(url)).toBe(A);
    expect((await a.getStoredPlaylists()).map((p) => p.name)).toEqual(["A-only-playlist"]);
  });

  it("two racing first opens: the second claimant is refused and the first keeps its database", async () => {
    useUserFiles();
    const url = await unownedFile("race");

    hold.held = new Promise<void>((r) => (hold.release = r));
    hold.armed = true;
    const asB = forUserAt(B, "race").getLastSync(); // reads "no owner", then waits
    const a = forUserAt(A, "race");
    await a.setUserTzOffset(-300); // A's open provisions the file for A
    await a.storePlaylists([playlistOf("A")], "A-only-me");
    hold.release!();
    await expect(asB).rejects.toMatchObject({ code: "owner-mismatch" });

    expect(await ownerOf(url)).toBe(A);
    await expect(forUserAt(B, "race").getStoredPlaylists()).rejects.toMatchObject({ code: "owner-mismatch" });
  });
});
