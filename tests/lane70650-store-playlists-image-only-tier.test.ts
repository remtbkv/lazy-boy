// Lane 70650 (finding 70629-2, from lane 70629's review): storePlaylists' image-only tier says
// "• NO library_seq" and "• YES write_seq" (src/lib/db.ts, the `diff.tier === "image-only"` branch),
// and no test ran db.ts on that rule: scripts/test-playlist-sync.mjs checks its own copy of the SQL,
// so a db.ts-only change that bumps library_seq there passed the full npm test. This runs the real
// store (ownerStore over the throwaway local file tests/setup.ts names, no network): a rotated
// cover leaves library_seq where it was and moves write_seq by exactly one.
//
// Control: a renamed playlist is a list change (the rewrite tier, which bumps both markers), so a
// store that never moves library_seq fails here.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

const pl = (id: string, name = `List ${id}`, image: string | null = `https://img.example/${id}-a.jpg`) => ({
  id,
  name,
  ownerId: "me",
  image,
  trackCount: 3,
});
const seeded = [pl("p1"), pl("p2"), pl("p3")];

async function markers() {
  const c = await rawClient();
  const rows = (await c.execute("SELECT key, value FROM meta WHERE key IN ('library_seq', 'write_seq')")).rows;
  const get = (k: string) => {
    const v = rows.find((r) => r.key === k)?.value;
    return v == null ? null : Number(v);
  };
  return { library_seq: get("library_seq"), write_seq: get("write_seq") };
}

async function listRows() {
  const c = await rawClient();
  return (await c.execute("SELECT id, name, image FROM playlists ORDER BY position")).rows.map(
    (r) => `${r.id}|${r.name}|${r.image}`,
  );
}

describe("storePlaylists' image-only tier on the real store (70629-2)", () => {
  // The first case is the file's first store open (lane 70191 gives the same allowance).
  beforeEach(async () => {
    await resetStore();
    await store.storePlaylists(seeded, "me");
  }, 60_000);

  it("only one cover rotated: library_seq unchanged, write_seq up by exactly 1, the image written", async () => {
    const before = await markers();
    expect(before.library_seq).not.toBeNull();
    expect(before.write_seq).not.toBeNull();

    await store.storePlaylists([pl("p1"), pl("p2", "List p2", "https://img.example/p2-b.jpg"), pl("p3")], "me");

    const after = await markers();
    expect(after.library_seq).toBe(before.library_seq);
    expect(after.write_seq).toBe((before.write_seq as number) + 1);
    // The new art landed, so the tier really ran (an unchanged-tier no-op would also keep library_seq).
    expect(await listRows()).toEqual([
      "p1|List p1|https://img.example/p1-a.jpg",
      "p2|List p2|https://img.example/p2-b.jpg",
      "p3|List p3|https://img.example/p3-a.jpg",
    ]);
  });

  it("control: a renamed playlist is a list change, so library_seq moves (and write_seq too)", async () => {
    const before = await markers();

    await store.storePlaylists([pl("p1"), pl("p2", "Renamed p2"), pl("p3")], "me");

    const after = await markers();
    expect(after.library_seq).toBe((before.library_seq as number) + 1);
    expect(after.write_seq).toBeGreaterThan(before.write_seq as number);
    expect((await listRows())[1]).toBe("p2|Renamed p2|https://img.example/p2-a.jpg");
  });
});
