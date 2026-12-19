// Lane 71712 finding 1: the daily chores read the day-4 `revoked` list once, then delete each
// uid. A friend who signs in again between that read and their turn must keep their account
// (/privacy: "deletes your data on the fourth day, unless you sign in again").
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runPhase4aChores } from "@/lib/daily-4a";
import { LEASE_WINDOW_MS, runDeletion } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { seedUser } from "./isolation/harness";
import { world, type World } from "./lane71720-world";

const A = "aaaaaaaaaaaa"; // the admin
const B = "bbbbbbbbbbbb"; // revoked three days ago, signs in again during the run
const D = "dddddddddddd"; // a deletion the run retries first
const NOW = Date.UTC(2026, 11, 20, 9, 0);
const DAY = 86_400_000;
let w: World;

beforeEach(async () => {
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  w = await world(NOW);
  await seedUser(w.db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(w.db.raw(), { uid: B, status: "revoked", statusAt: NOW - 3 * DAY });
  await seedUser(w.db.raw(), { uid: D, status: "deleting", statusAt: NOW - DAY });
  await w.userFile(`lb-u-${B}`, B);
  await w.userFile(`lb-u-${D}`, D);
});
afterEach(() => {
  w.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("a friend who signs in again after the day-4 list was read keeps their account and database", async () => {
  let signedIn = false;
  const out = await runPhase4aChores({
    now: () => w.clock.now,
    // The retry of D runs first; B signs in while it does (identity-read.ts moves revoked to active).
    deleteAccount: async (uid, from) => {
      if (uid === D && !signedIn) {
        signedIn = true;
        expect((await resolveSignIn({ id: `sp-${B}`, account_id: `acct-${B}` }, w.clock.now)).kind).toBe("allowed");
      }
      return runDeletion(uid, w.deps(), from);
    },
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    wait: async (ms) => void (w.clock.now += ms),
  });
  expect(signedIn).toBe(true);
  expect((await w.q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("active");
  expect(w.files.has(`lb-u-${B}`)).toBe(true);
  expect(w.destroyed).toEqual([`lb-u-${D}`]);
  expect(out.deletions).toBe("retried done; day4 refused:status; invites none");
});

it("a friend still revoked on day 4 is deleted as before", async () => {
  const out = await runPhase4aChores({
    now: () => w.clock.now,
    deleteAccount: (uid, from) => runDeletion(uid, w.deps(), from),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    wait: async (ms) => void (w.clock.now += ms),
  });
  expect(w.clock.now).toBe(NOW + LEASE_WINDOW_MS + 2_000);
  expect((await w.q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("deleted");
  expect(w.destroyed.sort()).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
  expect(out.deletions).toBe("retried done; day4 pending:window; invites none; after the window done");
});
