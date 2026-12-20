// Lane 71762, finding 71762-1 (the P2/P3 port line, fix/71730-port; seen in scenario 8): a friend whose grant the
// tick confirmed revoked, and whom the daily chores will delete on day 4 unless they sign in first, opens Home and
// is sent to /login, the page that explains nothing, where decision 20 (require-user.ts:39-40, PHASE4A.md:336: "a
// dead grant goes to /reconnect from every page") sends a dead grant to /reconnect. A `needs_reconnect` friend, the
// state 10 minutes earlier, does reach /reconnect (the positive control). The cause: identity.ts:72 admits only
// active and needs_reconnect, so a `revoked` session is refused as signed out, without session-gate.ts's deadGrant
// mark, and requirePageUser picks /login. Brought to converge by lane 71758 on lane 71716's harness (lane 71728's port).
import "./lane71716-env";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71716-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71716-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71716-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

import { accountOf, appQuery, Browser, fileJoinRequest, installFetch, inviteDeps, run, seedRem, signIn, spotify } from "./lane71716-world";
import { main as inviteMain } from "../scripts/invite.mjs";

// Converge typechecks the .mjs scripts through allowJs: loosened as tests/lane71716-s1-join-claim.test.ts does.
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

const f1 = new Browser("F1");
let uid = "";

async function tickOnce() {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const afters: Promise<unknown>[] = [];
  const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const } };
  await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
  await Promise.allSettled(afters);
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  await seedRem();
  await signIn(new Browser("REM"), "REM");
  const rid = await fileJoinRequest(f1, "F1");
  expect(await invite(["--approve", rid], inviteDeps())).toBe(0);
  expect(await signIn(f1, "F1")).not.toMatch(/error=/);
  uid = String((await appQuery("SELECT uid FROM users WHERE account_id = ?", [accountOf("F1")]))[0].uid);
  spotify.dayStart = Date.now() - 86_400_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  // F1 removes the app at Spotify; the tick finds it at the first refresh after the hour-long token expires.
  spotify.dead.add("F1");
  vi.setSystemTime(Date.now() + 61 * 60_000);
  await tickOnce();
});

describe("finding 71762-1: a revoked friend's Home explains nothing before the sign-in that would save their data", () => {
  // Converge revokes a friend's young grant at the first failure (Rem, Dec 19, 2:58 AM; lane 71808),
  // where the port line held needs_reconnect for 10 minutes first, so the control is set by hand.
  it("revoked at the first failure (day 4's deletion scheduled): Home sends the friend to /reconnect", async () => {
    expect((await appQuery("SELECT status FROM users WHERE uid = ?", [uid]))[0].status).toBe("revoked");
    expect(await run(f1, async () => (await import("@/app/(app)/home/page")).default())).toEqual({ kind: "redirect", to: "/reconnect" });
  });

  it("needs_reconnect (the positive control): Home sends the friend to /reconnect", async () => {
    await appQuery("UPDATE users SET status = 'needs_reconnect' WHERE uid = ?", [uid]);
    expect(await run(f1, async () => (await import("@/app/(app)/home/page")).default())).toEqual({ kind: "redirect", to: "/reconnect" });
  });
});
