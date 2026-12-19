// Lane 71712 finding 2: `invite.mjs --approve` stopped after it created `lb-u-<uid>` and before it
// wrote the database's `meta` keys leaves a `provisioning` row and a database with no owner.
// `invite.mjs --revoke` and the 14-day expiry (both withdrawInvite) must remove both; an invite
// whose approval finished (`invited`) still has its owner checked as before.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readOwner, withdrawInvite } from "@/lib/deletion";
import { seedUser } from "./isolation/harness";
import { world, type World } from "./lane71720-world";

const A = "aaaaaaaaaaaa";
const K = "kkkkkkkkkkkk";
const NOW = Date.UTC(2026, 11, 20, 9, 0);
let w: World;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  w = await world(NOW);
  await seedUser(w.db.raw(), { uid: A, status: "active", admin: true });
});
afterEach(() => {
  w.close();
  vi.restoreAllMocks();
});

const seedRow = (status: string) =>
  w.q("INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, invited_at) VALUES (:u, NULL, 'invite:k', :d, :s, :t, :t)", {
    u: K,
    d: `lb-u-${K}`,
    s: status,
    t: NOW - 15 * 86_400_000,
  });
// Both runners' owner read (deletion.ts readOwner), over the scripted Platform's files.
const ownerOf = async (name: string) => {
  const file = w.files.get(name);
  if (!file) return null;
  const c = createClient({ url: `file:${file}` });
  try {
    return await readOwner((sql) => c.execute(sql));
  } finally {
    c.close();
  }
};
const noMeta = async (name: string) => {
  const c = createClient({ url: `file:${w.files.get(name)}` });
  await c.execute("DROP TABLE meta");
  c.close();
};

for (const crash of ["before the meta keys", "before the schema"]) {
  it(`withdraws a provisioning row whose approval stopped ${crash}, and its database`, async () => {
    await seedRow("provisioning");
    await w.userFile(`lb-u-${K}`, null);
    if (crash === "before the schema") await noMeta(`lb-u-${K}`);
    expect(await withdrawInvite(K, w.deps({ ownerOf }))).toEqual({ kind: "done" });
    expect(await w.q("SELECT uid FROM users WHERE uid = :u", { u: K })).toEqual([]);
    expect(w.destroyed).toEqual([`lb-u-${K}`]);
  });
}

it("still refuses an invited row whose own database has no owner", async () => {
  await seedRow("invited");
  await w.userFile(`lb-u-${K}`, null);
  expect(await withdrawInvite(K, w.deps({ ownerOf }))).toEqual({ kind: "refused", reason: "owner-mismatch" });
  expect(w.destroyed).toEqual([]);
});

it("still refuses a provisioning row whose own database names someone else", async () => {
  await seedRow("provisioning");
  await w.userFile(`lb-u-${K}`, A);
  expect(await withdrawInvite(K, w.deps({ ownerOf }))).toEqual({ kind: "refused", reason: "owner-mismatch" });
  expect(w.destroyed).toEqual([]);
});
