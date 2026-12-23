// Lane 71749, finding 71736 F3: under SIGNUPS=owner (the freeze, PLAN §13.6) every non-admin
// sign-in is refused before a revoked friend's row can move back to active (identity-read.ts), so
// the friend cannot stop the day-4 clock. The daily run now deletes nobody on day 4 while the
// freeze stands; a deletion already under way (`deleting`) still finishes, and the friend is
// deleted at the first run after the freeze lifts unless they reconnect first.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execDeletionStatements, getAppMeta } from "@/lib/app-db";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { runDeletion, type DeletionDeps } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.UTC(2026, 11, 19, 9, 0);
const DAY = 86_400_000;
const A = "aaaaaaaaaaaa"; // the admin
const B = "bbbbbbbbbbbb"; // revoked three days ago: day 4
const D = "dddddddddddd"; // a deletion already under way
let db: ReturnType<typeof freshAppDb>;
let clock: number;
let owners: Map<string, string>;
let destroyed: string[];
let asked: string[];
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const statusOf = async (uid: string) => (await q("SELECT status, status_at FROM users WHERE uid = :u", { u: uid }))[0];

function delDeps(): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [...owners.keys()],
    ownerOf: async (name) => owners.get(name) ?? null,
    async destroy(name) {
      owners.delete(name);
      destroyed.push(name);
    },
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: () => clock,
    by: "test",
  };
}

function daily(): DailyDeps {
  return {
    now: () => NOW,
    deleteAccount: (uid: string, from?: string) => (asked.push(uid), runDeletion(uid, delDeps(), from)),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    wait: async (ms) => {
      clock += ms;
    },
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock = NOW;
  owners = new Map([
    [`lb-u-${B}`, B],
    [`lb-u-${D}`, D],
  ]);
  destroyed = [];
  asked = [];
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "revoked", statusAt: NOW - 3 * DAY });
  await seedUser(db.raw(), { uid: D, status: "deleting", statusAt: NOW - DAY });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71736 F3: the freeze holds day-4 deletions", () => {
  for (const mode of ["owner", undefined] as const) {
    it(`SIGNUPS=${mode ?? "unset"}: the revoked friend is kept, untouched, and the deletion under way still finishes`, async () => {
      vi.stubEnv("SIGNUPS", mode);
      // The rescue the freeze blocks: B's sign-in is refused, so nothing moves B off revoked.
      expect((await resolveSignIn({ id: `sp-${B}`, account_id: `acct-${B}` }, NOW)).kind).toBe("refused");
      const out = await runPhase4aChores(daily());
      expect(out.deletions).toContain("day4 held:signups-owner");
      expect(asked).not.toContain(B);
      expect(await statusOf(B)).toEqual({ status: "revoked", status_at: NOW - 3 * DAY });
      expect(owners.get(`lb-u-${B}`)).toBe(B);
      expect(destroyed).toEqual([`lb-u-${D}`]);
      expect((await statusOf(D)).status).toBe("deleted");
    });
  }

  it("control, SIGNUPS=invite: the same run deletes the revoked friend", async () => {
    vi.stubEnv("SIGNUPS", "invite");
    const out = await runPhase4aChores(daily());
    expect(out.deletions).toContain("day4 pending:window");
    expect(destroyed.sort()).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
    expect((await statusOf(B)).status).toBe("deleted");
  });

  it("an app-wide hold still reads held:grant-wide under the freeze", async () => {
    vi.stubEnv("SIGNUPS", "owner");
    await q("INSERT INTO events (at, uid, code) VALUES (:t, NULL, 'grant-wide')", { t: NOW - DAY });
    const out = await runPhase4aChores(daily());
    expect(out.deletions).toContain("day4 held:grant-wide");
    expect(asked).not.toContain(B);
  });
});
