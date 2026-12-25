// Lane 71441, finding 71353-1: when a case times out, vitest starts the next one while the
// timed-out case's observe() keeps running against the same sim.db. observe() decides
// storeChanged from a dump of every table before and after its own call (authz-harness.ts), so a
// write by the straggler between those dumps turned a refused principal into "allow" (seen as
// `action removeFromPlaylistAction as revoked: allow (marker=false remBearer=true
// storeChanged=true) :: {"ok":false,"error":"Not authenticated"}` under load at 08c881a7).
//
// The first case is that timed-out case: its observe() waits on a deferred past the case's own
// 1 s timeout (`it.fails` turns the timeout into a pass), then writes the store. The second
// observes a refused principal whose call lets the straggler go and waits for its write. Unless
// observe() waits for the previous one to settle, that write lands between the second's dumps.
import { beforeAll, describe, expect, it } from "vitest";
import { observe, seedRem } from "./authz-harness";
import { copy } from "../copy-text";

let release!: () => void;
const held = new Promise<void>((r) => (release = r));
let wrote!: () => void;
const stragglerWrote = new Promise<void>((r) => (wrote = r));

// Provision the store and load @/lib/db once under their own timeout, so the 1 s case below is
// spent inside observe(), not on the cold start.
beforeAll(async () => {
  await seedRem();
}, 120_000);

// The cases share the deferred above, so they run in file order even under --sequence.shuffle.
describe("observe() after a case that timed out", { shuffle: false }, () => {
  it.fails(
    "a case whose observe() outlives its timeout (vitest moves on without it)",
    async () => {
      await observe("rem", async () => {
        // Nothing else lets the straggler go once observe() is serialized; 5 s is past this
        // case's timeout, so the case still times out.
        setTimeout(release, 5_000);
        await held;
        const db = await import("@/lib/db");
        await db.recordClientMetrics([{ session: "s-straggler", page: "/lane71441-straggler", event: "ttfb", value: 1, meta: "pv:v1" }]);
        wrote();
        return { ok: true };
      });
    },
    1_000,
  );

  it("the next case's refused principal sees no store change from the straggler", async () => {
    const obs = await observe("revoked", async () => {
      release();
      await stragglerWrote;
      return { ok: false, error: copy("ER16") };
    });
    expect(obs.storeChanged, "the timed-out case's write landed inside this case's dumps").toBe(false);
    expect(obs.observed).toBe("deny");
  });
});
