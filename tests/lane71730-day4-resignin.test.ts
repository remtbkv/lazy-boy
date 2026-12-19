// Lane 71730, finding 71712-1: the day-4 deletion must not take a friend who signed in again
// after the daily run listed them. The chore reads its candidates once (app-db.ts
// dailyCandidates), then retries every `deleting` user before it reaches the day-4 list, so a
// sign-in can land in between. The job's compare-and-set is now on the status and status_at the
// list read: a re-sign-in (revoked -> active) or a fresh revocation (a new status_at) wins.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, execDeletionStatements } from "@/lib/app-db";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { LEASE_WINDOW_MS, runDeletion, type DeletionDeps, type DeletionExpect } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.UTC(2026, 9, 20, 9, 0);
const DAY = 86_400_000;
const A = "aaaaaaaaaaaa"; // the admin
const B = "bbbbbbbbbbbb"; // revoked three days ago: day 4
const D = "dddddddddddd"; // a deletion the run retries first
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
    deleteAccount: (uid: string, expect?: DeletionExpect) => runDeletion(uid, delDeps(), expect),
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
    [`lb-u-${D}`, D],
  ]);
  destroyed = [];
  onOwnerRead = null;
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "revoked", statusAt: NOW - 3 * DAY });
  await seedUser(db.raw(), { uid: D, status: "deleting", statusAt: NOW - DAY });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71712-1: a sign-in after the candidate list wins over the day-4 deletion", () => {
  it("B signs in while the run retries D's deletion: B keeps the account and the database", async () => {
    // The review's scenario: the retry of the `deleting` user runs first (daily-4a.ts), and B's
    // sign-in lands during it, after dailyCandidates listed B as due.
    let signedIn = false;
    onOwnerRead = async (name) => {
      if (name !== `lb-u-${D}` || signedIn) return;
      signedIn = true;
      const o = await resolveSignIn({ id: `sp-${B}`, account_id: `acct-${B}` }, NOW + 1_000);
      expect(o.kind).toBe("allowed");
    };
    const out = await runPhase4aChores(daily());
    expect(signedIn).toBe(true);
    expect(await statusOf(B)).toEqual({ status: "active", status_at: NOW + 1_000 });
    expect(destroyed).toEqual([`lb-u-${D}`]);
    expect(owners.get(`lb-u-${B}`)).toBe(B);
    expect(out.deletions).toContain("day4 refused:status");
    // D's own deletion still finishes in the run.
    expect((await statusOf(D)).status).toBe("deleted");
  });

  it("with no sign-in, the same run deletes B (the control)", async () => {
    const out = await runPhase4aChores(daily());
    expect(destroyed.sort()).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
    expect((await statusOf(B)).status).toBe("deleted");
    expect(out.deletions).toContain("day4 pending:window");
  });
});

describe("71712-1: runDeletion's compare-and-set is on the status and status_at the caller read", () => {
  it("refuses when the row moved since the caller's read (a sign-in), before any owner read", async () => {
    await q("UPDATE users SET status = 'active', status_at = :t WHERE uid = :u", { t: NOW + 5, u: B });
    let reads = 0;
    onOwnerRead = async () => void reads++;
    expect(await runDeletion(B, delDeps(), { status: "revoked", statusAt: NOW - 3 * DAY })).toEqual({ kind: "refused", reason: "status" });
    expect(reads).toBe(0);
    expect(destroyed).toEqual([]);
    expect(await statusOf(B)).toEqual({ status: "active", status_at: NOW + 5 });
  });

  it("refuses when the row was revoked again since the caller's read (same status, a new status_at)", async () => {
    await q("UPDATE users SET status_at = :t WHERE uid = :u", { t: NOW - DAY, u: B });
    expect(await runDeletion(B, delDeps(), { status: "revoked", statusAt: NOW - 3 * DAY })).toEqual({ kind: "refused", reason: "status" });
    expect(destroyed).toEqual([]);
    expect((await statusOf(B)).status).toBe("revoked");
  });

  it("a status_at change between the job's own read and its step 1 also wins (the compare-and-set itself)", async () => {
    // A sign-in and a new revocation land while the guard reads the owner, after readRow.
    // Each owner read moves status_at by one: with the caller's expectation and without it (the
    // Disconnect path compares against its own read).
    onOwnerRead = async () => {
      await q("UPDATE users SET status_at = status_at + 1 WHERE uid = :u", { u: B });
    };
    expect(await runDeletion(B, delDeps(), { status: "revoked", statusAt: NOW - 3 * DAY })).toEqual({ kind: "refused", reason: "status" });
    expect(await runDeletion(B, delDeps())).toEqual({ kind: "refused", reason: "status" });
    expect(destroyed).toEqual([]);
    expect(await statusOf(B)).toEqual({ status: "revoked", status_at: NOW - 3 * DAY + 2 });
  });

  it("proceeds when the row is as the caller read it", async () => {
    expect(await runDeletion(B, delDeps(), { status: "revoked", statusAt: NOW - 3 * DAY })).toEqual({ kind: "pending", step: "window" });
    expect(destroyed).toEqual([`lb-u-${B}`]);
    clock = NOW + LEASE_WINDOW_MS;
    expect(await runDeletion(B, delDeps())).toEqual({ kind: "done" });
    expect((await statusOf(B)).status).toBe("deleted");
  });
});
