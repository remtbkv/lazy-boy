// Land 71758, Rem's ruling of Dec 19, 4:40 AM on lane 71791's For Rem 1 (with lane 71749 F10): keep 757bea1a (Log out
// with a dead grant ends the sessions and deletes the token row), and write the revocation verdict at Log out time.
// The verdict reads the token row's granted_at to tell a revocation from an expiry (grant-policy.ts: no row to date it
// = expired, kept), so once Log out has deleted the row a friend who removed the app at Spotify and then pressed Log
// out was never deleted. Known answers, over the app database and the daily chores (tests/isolation/daily-4a's deps):
// - a friend whose grant died (needs_reconnect, as markGrantDead leaves it, token row young) presses Log out: the
//   day-4 daily run deletes them;
// - a friend with a live grant who logs out is kept.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { logOutFrom } from "@/lib/account";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { mintUid } from "@/lib/identity";
import { logOutGate } from "@/lib/session-gate";
import { tokenKeysReady } from "@/lib/token-keys";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./harness";

const REM = "aaaaaaaaaaaa";
const GONE = "rrrrrrrrrrrr";
const LIVE = "llllllllllll";
const DAY = 86_400_000;
let db: ReturnType<typeof freshAppDb>;
const statusOf = async (uid: string) =>
  String((await db.raw().execute({ sql: "SELECT status FROM users WHERE uid = ?", args: [uid] })).rows[0].status);

function deps(now: number): DailyDeps & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    now: () => now,
    deleteAccount: async (uid) => (deleted.push(uid), { kind: "done" }),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  await tokenKeysReady();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await seedUser(db.raw(), { uid: REM, status: "active", admin: true });
  // GONE's refresh answered invalid_grant a minute ago: markGrantDead stopped them and kept the row.
  await seedUser(db.raw(), { uid: GONE, status: "needs_reconnect", statusAt: Date.now() - 60_000 });
  await seedUser(db.raw(), { uid: LIVE, status: "active", statusAt: Date.now() - 60_000 });
  const far = Math.floor(Date.now() / 1000) + 3600;
  for (const uid of [REM, GONE, LIVE]) {
    await appTokenStore().set(mintUid(uid), { accessToken: `at-${uid}`, refreshToken: `rt-${uid}`, expiresAt: far });
  }
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Log out with a dead grant writes the revocation verdict (Rem, Dec 19, 4:40 AM)", () => {
  it("a friend who revoked at Spotify and pressed Log out is deleted by the day-4 daily run", async () => {
    await logOutFrom(logOutGate({ uid: GONE, error: "RefreshTokenError", expires: "" } as never));
    const d = deps(Date.now() + 3 * DAY + 3_600_000);
    await runPhase4aChores(d);
    console.log(`[71758 logout verdict] status after Log out ${await statusOf(GONE)}, day-4 deletions ${JSON.stringify(d.deleted)}`);
    expect(d.deleted).toContain(GONE);
  });

  it("(control) a friend with a live grant who logs out is kept", async () => {
    await logOutFrom(logOutGate({ uid: LIVE, expires: "" } as never));
    const d = deps(Date.now() + 3 * DAY + 3_600_000);
    await runPhase4aChores(d);
    expect(d.deleted).not.toContain(LIVE);
    expect(await statusOf(LIVE)).toBe("active");
  });
});
