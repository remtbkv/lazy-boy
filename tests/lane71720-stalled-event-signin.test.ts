// Lane 71712 finding 3: a day-4 deletion that stalls on Turso's list records `deletion-stalled`,
// and SECURITY.md's runbook has Rem run `user.mjs --remove` for every such uid whose row has not
// reached `deleted`. A friend who then signs in again (revoked to active) cancelled that deletion
// (/privacy: "unless you sign in again"), so the sign-in must clear the event, reported or not.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDeletion } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { seedUser } from "./isolation/harness";
import { world, type World } from "./lane71720-world";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const NOW = Date.UTC(2026, 11, 20, 9, 0);
const DAY = 86_400_000;
let w: World;
const down = async (): Promise<never> => {
  throw new Error("503");
};
// The runbook's query (docs/SECURITY.md, "Deleting a friend's data").
const runbook = async () =>
  (await w.q("SELECT e.uid AS uid FROM events e JOIN users u ON u.uid = e.uid WHERE e.code = 'deletion-stalled' AND u.status <> 'deleted' ORDER BY e.uid")).map(
    (r) => r.uid,
  );

beforeEach(async () => {
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  w = await world(NOW);
  await seedUser(w.db.raw(), { uid: A, status: "active", admin: true });
  for (const u of [B, C]) {
    await seedUser(w.db.raw(), { uid: u, status: "revoked", statusAt: NOW - 3 * DAY });
    await w.userFile(`lb-u-${u}`, u);
  }
});
afterEach(() => {
  w.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

for (const reported of [false, true]) {
  it(`a friend who signs in after their day-4 deletion stalled leaves the runbook's list (event ${reported ? "reported" : "not yet reported"})`, async () => {
    for (const u of [B, C]) expect(await runDeletion(u, w.deps({ databases: down }), "revoked")).toEqual({ kind: "pending", step: "check" });
    if (reported) await w.q("UPDATE events SET alarmed = 1");
    expect(await runbook()).toEqual([B, C]);
    expect((await resolveSignIn({ id: `sp-${B}`, account_id: `acct-${B}` }, NOW + 3_600_000)).kind).toBe("allowed");
    // C did not come back: C stays on the list; B, active again, is off it.
    expect(await runbook()).toEqual([C]);
    expect(w.destroyed).toEqual([]);
  });
}
