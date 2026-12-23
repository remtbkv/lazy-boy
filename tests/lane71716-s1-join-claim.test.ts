// Lane 71716, scenario 1 (the production line, 2bc26885): five friends and the owner come in the
// production way. Each friend files the /join form; Rem approves with scripts/invite.mjs; each
// signs in through Auth.js's real OAuth callback with the request cookie. Along the way: F2 signs
// in before Rem approves, F3's Spotify answers the dev-mode 403 (not yet on the dashboard's list),
// F4's claim races a second window (the join link opened on another device), F5 takes the sixth
// place and a sixth friend meets the six-place cap (SEATS 6 since land 71758; F5 met a five-place
// cap before). Local files and a scripted Spotify and Turso only.
import "./lane71716-env";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71716-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71716-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71716-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

import {
  accountOf,
  appQuery,
  Browser,
  dbQuery,
  fileJoinRequest,
  finishSignIn,
  FRIENDS,
  inBrowser,
  installFetch,
  inviteDeps,
  inviteLogs,
  openJoinLink,
  REM_UID,
  seedRem,
  SESSION_COOKIE,
  signIn,
  spotify,
  spotifyIdOf,
  startSignIn,
  type Person,
} from "./lane71716-world";
import { main as inviteMain } from "../scripts/invite.mjs";

// Lane 71728: converge/final typechecks tests with the .mjs scripts typed through allowJs, so the
// script is loosened as tests/isolation/invite-user-scripts.test.ts does.
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

const b = Object.fromEntries((["REM", ...FRIENDS] as Person[]).map((p) => [p, new Browser(p)])) as Record<Person, Browser>;
const rid: Partial<Record<Person, string>> = {};
const userOf = async (p: Person) => (await appQuery("SELECT uid, status, account_id, spotify_id, db_name FROM users WHERE account_id = ?", [accountOf(p)]))[0];

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  installFetch();
  await seedRem();
});

describe("scenario 1: five friends and the owner join, are approved and claim", () => {
  it("Rem signs in as the admin row", async () => {
    const loc = await signIn(b.REM, "REM");
    expect(loc).not.toMatch(/error=/);
    expect(b.REM.jar.has(SESSION_COOKIE)).toBe(true);
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [REM_UID]))[0].n).toBe(1);
  });

  it("each friend files the /join form and holds a signed request cookie; nothing else is stored", async () => {
    for (const p of FRIENDS) rid[p] = await fileJoinRequest(b[p], p);
    expect(new Set(Object.values(rid)).size).toBe(5);
    expect(await appQuery("SELECT count(*) AS n FROM requests WHERE status = 'pending'")).toEqual([{ n: 5 }]);
    expect(await appQuery("SELECT count(*) AS n FROM users")).toEqual([{ n: 1 }]);
  });

  it("F2 signs in before Rem approves: refused, nothing written, the request still pending", async () => {
    const loc = await signIn(b.F2, "F2");
    expect(loc).toMatch(/error=/);
    expect(b.F2.jar.has(SESSION_COOKIE)).toBe(false);
    expect(await userOf("F2")).toBeUndefined();
    expect((await appQuery("SELECT status FROM requests WHERE id = ?", [rid.F2!]))[0].status).toBe("pending");
  });

  it("Rem approves F1-F5 with invite.mjs (six places, Rem and five); a sixth friend's approval is refused", async () => {
    for (const p of FRIENDS) expect(await invite(["--approve", rid[p]], inviteDeps())).toBe(0);
    await appQuery(
      "INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('sixthfriend2', 'six@example.com', 'Six', 'pending', 0, 0, 'v')",
    );
    await expect(invite(["--approve", "sixthfriend2"], inviteDeps())).rejects.toThrow(/6 places/);
    expect(await appQuery("SELECT status, count(*) AS n FROM users GROUP BY status ORDER BY status")).toEqual([
      { status: "active", n: 1 },
      { status: "invited", n: 5 },
    ]);
    expect((await appQuery("SELECT status, uid FROM requests WHERE id = 'sixthfriend2'"))[0]).toEqual({ status: "pending", uid: null });
    await appQuery("DELETE FROM requests WHERE id = 'sixthfriend2'");
  });

  it("F1 claims at sign-in: their own row, database and token row", async () => {
    const loc = await signIn(b.F1, "F1");
    expect(loc).not.toMatch(/error=/);
    const u = await userOf("F1");
    expect(u).toMatchObject({ status: "active", spotify_id: spotifyIdOf("F1"), db_name: `lb-u-${u.uid}` });
    expect((await dbQuery(String(u.db_name), "SELECT value FROM meta WHERE key = 'owner_uid'"))[0].value).toBe(u.uid);
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [u.uid as string]))[0].n).toBe(1);
    expect((await appQuery("SELECT status FROM requests WHERE id = ?", [rid.F1!]))[0].status).toBe("claimed");
  });

  it("F2, refused before approval, signs in again after it and claims", async () => {
    const loc = await signIn(b.F2, "F2");
    expect(loc).not.toMatch(/error=/);
    expect(await userOf("F2")).toMatchObject({ status: "active" });
  });

  it("F3's Spotify answers the dev-mode 403: /?from=spotify, the invite left unclaimed; once on the list, F3 claims", async () => {
    spotify.notRegistered.add("F3");
    const loc = await signIn(b.F3, "F3");
    // 71732 L1 sent it to /join?error=spotify; lane 72094: "/", where the cookie's request stands.
    expect(loc).toMatch(/\/\?from=spotify$/);
    const before = (await appQuery("SELECT status, account_id FROM users WHERE spotify_id = ?", [`invite:${rid.F3}`]))[0];
    expect(before).toEqual({ status: "invited", account_id: null });
    spotify.notRegistered.delete("F3");
    expect(await signIn(b.F3, "F3")).not.toMatch(/error=/);
    expect(await userOf("F3")).toMatchObject({ status: "active" });
  });

  it("F4's claim races a second window (the join link on another device): one row, one claim, one token row", async () => {
    // The approve lines for F1-F4 were printed in order; F4's link is the fourth.
    const links = inviteLogs.filter((l) => l.includes("/api/join/link?t="));
    expect(links.length).toBe(5); // F1-F5 approved (SEATS 6); F4's link is still the fourth
    const phone = new Browser("F4-phone");
    await openJoinLink(phone, links[3]);
    expect(phone.jar.get("lb-request")?.split(".")[1]).toBe(rid.F4);
    const stateA = await inBrowser(b.F4, () => startSignIn());
    const stateB = await inBrowser(phone, () => startSignIn());
    spotify.codeDelayMs = 30;
    const [locA, locB] = await Promise.all([inBrowser(b.F4, () => finishSignIn("F4", stateA)), inBrowser(phone, () => finishSignIn("F4", stateB))]);
    spotify.codeDelayMs = 0;
    const rows = await appQuery("SELECT uid, status FROM users WHERE account_id = ?", [accountOf("F4")]);
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe("active");
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [rows[0].uid as string]))[0].n).toBe(1);
    expect((await appQuery("SELECT status FROM requests WHERE id = ?", [rid.F4!]))[0].status).toBe("claimed");
    // Both windows belong to the person who holds the invite: each ends signed in.
    expect({ locA, locB }).toEqual({ locA: expect.not.stringMatching(/error=/), locB: expect.not.stringMatching(/error=/) });
    expect([b.F4.jar.has(SESSION_COOKIE), phone.jar.has(SESSION_COOKIE)]).toEqual([true, true]);
  });

  it("F5 signs in with the request cookie and claims the sixth place", async () => {
    expect(await signIn(b.F5, "F5")).not.toMatch(/error=/);
    expect(await userOf("F5")).toMatchObject({ status: "active", db_name: expect.stringMatching(/^lb-u-/) });
    expect((await appQuery("SELECT status FROM requests WHERE id = ?", [rid.F5!]))[0].status).toBe("claimed");
  });

  it("every row is bound to its own account and names its own database; no database names another owner", async () => {
    const rows = await appQuery("SELECT uid, account_id, spotify_id, db_name, status FROM users ORDER BY uid");
    expect(rows.length).toBe(6);
    for (const r of rows) {
      const p = String(r.account_id).replace(/-account$/, "").toUpperCase() as Person;
      expect(r.spotify_id).toBe(spotifyIdOf(p));
      const owner = (await dbQuery(String(r.db_name), "SELECT value FROM meta WHERE key = 'owner_uid'"))[0].value;
      expect(owner).toBe(r.uid);
    }
  });
});
