// Lane 71749, finding 71736 F1: day 4 must not delete a friend who reconnected after the daily run
// listed them. 71736's window: the chore reads the day-4 list once (dailyCandidates), then deletes
// each listed uid in turn, each deletion taking Turso Platform calls, so a friend listed second
// can sign in while the first one's deletion runs. Lane 71730's 71712-1 fix (the deletion starts
// only from the status and status_at the list read) closes it; this pins F1's own window, two
// friends due the same day, beside 71730's test of the retry window.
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
const B = "bbbbbbbbbbbb"; // revoked three days ago, deleted first (the list is by uid)
const C = "cccccccccccc"; // revoked three days ago, reconnects while B's deletion runs
let db: ReturnType<typeof freshAppDb>;
let clock: number;
let owners: Map<string, string>;
let destroyed: string[];
let onOwnerRead: ((name: string) => Promise<void>) | null;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const statusOf = async (uid: string) => (await q("SELECT status, status_at FROM users WHERE uid = :u", { u: uid }))[0];

function delDeps(): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [...owners.keys()],
    async ownerOf(name) {
      if (onOwnerRead) await onOwnerRead(name);
      return owners.get(name) ?? null;
    },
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
    deleteAccount: (uid: string, from?: string) => runDeletion(uid, delDeps(), from),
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
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock = NOW;
  owners = new Map([
    [`lb-u-${B}`, B],
    [`lb-u-${C}`, C],
  ]);
  destroyed = [];
  onOwnerRead = null;
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "revoked", statusAt: NOW - 3 * DAY });
  await seedUser(db.raw(), { uid: C, status: "revoked", statusAt: NOW - 3 * DAY - 60_000 });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71736 F1: a reconnect between the day-4 pick and the delete keeps the account", () => {
  it("C signs in while B's deletion reads its database's owner: C stays active with its database, B is deleted", async () => {
    let signedIn = false;
    onOwnerRead = async (name) => {
      if (name !== `lb-u-${B}` || signedIn) return;
      signedIn = true;
      const o = await resolveSignIn({ id: `sp-${C}`, account_id: `acct-${C}` }, NOW + 2_000);
      expect(o.kind).toBe("allowed");
    };
    const out = await runPhase4aChores(daily());
    expect(signedIn).toBe(true);
    expect(await statusOf(C)).toEqual({ status: "active", status_at: NOW + 2_000 });
    expect(owners.get(`lb-u-${C}`)).toBe(C);
    expect(destroyed).toEqual([`lb-u-${B}`]);
    expect((await statusOf(B)).status).toBe("deleted");
    expect(out.deletions).toContain("day4 pending:window,refused:status");
  });

  it("control: with no sign-in the same run deletes both", async () => {
    const out = await runPhase4aChores(daily());
    expect(destroyed.sort()).toEqual([`lb-u-${B}`, `lb-u-${C}`]);
    expect((await statusOf(C)).status).toBe("deleted");
    expect(out.deletions).toContain("day4 pending:window,pending:window");
  });
});
