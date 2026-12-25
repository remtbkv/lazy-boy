// Lane 71796 (lane 71780's section 7, A1): /admin/requests' decisions. Approve (robot mode) moves a
// pending request to rem_ok for the Zenbook; Added walks what is left of pending -> rem_ok ->
// allowlisted -> approved and provisions the friend as the approver's approval does (the robot's
// manual fallback from allowlist_blocked included); Decline rejects. The action answers only the
// admin, and the page lists the open requests with the buttons each state allows. Fixtures only:
// no agent opens the real page (CLAUDE.md core rule 6).
import { existsSync } from "node:fs";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserFiles } from "./user-dbs";
import { copy } from "../copy-text";

const gate = vi.hoisted(() => ({ value: { uid: "remremremrem", admin: true } as unknown }));
vi.mock("@/lib/require-user", () => ({
  requireActionUser: async () => gate.value,
  requirePageUser: async () => gate.value,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ refresh: () => {} }),
}));

let dir: string;
let app: Client;

beforeEach(async () => {
  dir = useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("ALLOWLIST_MODE", "");
  vi.stubEnv("AUTH_SECRET", "test-auth-secret-0123456789");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  gate.value = { uid: "remremremrem", admin: true };
  await (await import("@/lib/app-db")).seatsHeld();
  app = createClient({ url: process.env.APP_DATABASE_URL as string, intMode: "number" });
});
afterEach(() => {
  app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

let n = 0;
async function seed(status: string): Promise<string> {
  const id = `bcdefghijk${"abcdefghijklmnopqrstuvwxyz"[n++ % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(n / 26)]}`;
  await app.execute({
    sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version)
          VALUES (:id, :email, :name, :status, 1, 1, 'v1')`,
    args: { id, email: `${id}@example.test`, name: `Friend ${id}`, status },
  });
  return id;
}
const row = async (id: string) =>
  (await app.execute({ sql: "SELECT status, uid FROM requests WHERE id = :id", args: { id } })).rows[0] as unknown as { status: string; uid: string | null };
/** The page is the gated user's own (src/lib/tab-user.ts). */
const pageUid = () => String((gate.value as { uid?: unknown }).uid);
const decide = async (id: string, d: string) => (await import("@/app/(app)/admin/requests/actions")).decideRequestAction(pageUid(), id, d);

describe("decisionsFor: the buttons per state and mode", () => {
  it("robot mode offers Approve on a pending request; manual does not; nothing past allowlisted", async () => {
    const { decisionsFor } = await import("@/lib/admin-requests");
    expect(decisionsFor("pending", "robot")).toEqual(["approve", "added", "decline"]);
    expect(decisionsFor("pending", "manual")).toEqual(["added", "decline"]);
    expect(decisionsFor("allowlist_blocked", "robot")).toEqual(["added", "decline"]);
    expect(decisionsFor("rem_ok", "robot")).toEqual(["added", "decline"]);
    expect(decisionsFor("allowlisted", "robot")).toEqual(["added"]);
    for (const s of ["approved", "claimed", "rejected"] as const) expect(decisionsFor(s, "robot")).toEqual([]);
  });
});

describe("the action", () => {
  it("Approve (robot, the default): pending -> rem_ok, nothing provisioned", async () => {
    const id = await seed("pending");
    expect(await decide(id, "approve")).toEqual({ ok: true, state: "rem_ok" });
    expect(await row(id)).toMatchObject({ status: "rem_ok", uid: null });
  });

  it("Approve under ALLOWLIST_MODE=manual is refused and moves nothing", async () => {
    vi.stubEnv("ALLOWLIST_MODE", "manual");
    const id = await seed("pending");
    expect((await decide(id, "approve")).ok).toBe(false);
    expect((await row(id)).status).toBe("pending");
  });

  it("Added from pending: approved in one tap, the friend's users row invited and database made", async () => {
    const id = await seed("pending");
    expect(await decide(id, "added")).toEqual({ ok: true, state: "approved" });
    const r = await row(id);
    expect(r.status).toBe("approved");
    const user = (await app.execute({ sql: "SELECT status, db_name FROM users WHERE uid = :uid", args: { uid: r.uid } })).rows[0];
    expect(user).toMatchObject({ status: "invited", db_name: `lb-u-${r.uid}` });
    expect(existsSync(path.join(dir, `lb-u-${r.uid}.db`))).toBe(true);
    // A second tap is a repeat, not a second place.
    expect(await decide(id, "added")).toEqual({ ok: true, state: "approved" });
    expect(Number((await app.execute("SELECT count(*) AS n FROM users")).rows[0].n)).toBe(1);
  });

  it("Added is the robot's fallback: allowlist_blocked and rem_ok go to approved", async () => {
    for (const s of ["allowlist_blocked", "rem_ok", "allowlisted"]) {
      const id = await seed(s);
      expect(await decide(id, "added"), s).toEqual({ ok: true, state: "approved" });
    }
  });

  it("Decline: pending, rem_ok and allowlist_blocked -> rejected; not once on Spotify's list", async () => {
    for (const s of ["pending", "rem_ok", "allowlist_blocked"]) {
      const id = await seed(s);
      expect(await decide(id, "decline"), s).toEqual({ ok: true, state: "rejected" });
    }
    const listed = await seed("allowlisted");
    expect((await decide(listed, "decline")).ok).toBe(false);
    expect((await row(listed)).status).toBe("allowlisted");
  });

  it("Added on a rejected or claimed request is refused and moves nothing", async () => {
    for (const s of ["rejected", "claimed"]) {
      const id = await seed(s);
      expect((await decide(id, "added")).ok, s).toBe(false);
      expect((await row(id)).status, s).toBe(s);
    }
  });

  it("answers only the admin: a friend's session, no session, a bad id or decision move nothing", async () => {
    const id = await seed("pending");
    gate.value = { uid: "friendfriend", admin: false };
    expect(await decide(id, "added")).toEqual({ ok: false, error: copy("AD12") });
    gate.value = { ok: false, error: copy("ER16") };
    expect(await decide(id, "added")).toEqual({ ok: false, error: copy("ER16") });
    gate.value = { uid: "remremremrem", admin: true };
    expect((await decide("not-an-id", "added")).ok).toBe(false);
    expect((await decide(id, "rem_ok")).ok).toBe(false);
    expect((await row(id)).status).toBe("pending");
  });
});

describe("the join link for another device (A6)", () => {
  it("an approved request gets a link the join route accepts; a second link replaces the first; nothing for an unapproved one or a friend", async () => {
    const id = await seed("pending");
    expect((await decide(id, "added")).ok).toBe(true);
    const mod = await import("@/app/(app)/admin/requests/actions");
    const first = await mod.joinLinkAction(pageUid(), id);
    expect(first).toMatchObject({ ok: true, path: expect.stringMatching(/^\/api\/join\/link\?t=[A-Za-z0-9_-]{43}$/) });
    const { GET } = await import("@/app/api/join/link/route");
    const follow = async (p: string) => (await GET(new Request(`https://lazy.example${p}`))).headers.get("location");
    expect(await follow((first as { path: string }).path)).toBe("/join");
    const second = await mod.joinLinkAction(pageUid(), id);
    expect(await follow((second as { path: string }).path)).toBe("/join");
    expect(await follow((first as { path: string }).path)).toBe("/join?error=link");

    const waiting = await seed("pending");
    expect((await mod.joinLinkAction(pageUid(), waiting)).ok).toBe(false);
    gate.value = { uid: "friendfriend", admin: false };
    expect(await mod.joinLinkAction(pageUid(), id)).toEqual({ ok: false, error: copy("AD12") });
  });
});

describe("the page", () => {
  it("a friend gets notFound before any read; the admin sees each open request and each approved one not yet signed in, closed ones not at all", async () => {
    gate.value = { uid: "friendfriend", admin: false };
    const Page = (await import("@/app/(app)/admin/requests/page")).default;
    await expect(Page()).rejects.toThrow("NEXT_NOT_FOUND");
    gate.value = { uid: "remremremrem", admin: true };
    const open = [await seed("pending"), await seed("allowlist_blocked"), await seed("approved")];
    const closed = [await seed("claimed"), await seed("rejected")];
    const text = JSON.stringify(await Page());
    for (const id of open) expect(text).toContain(`${id}@example.test`);
    for (const id of closed) expect(text).not.toContain(`${id}@example.test`);
    // Rem, Dec 24, 2026: no gray text, neither the intro paragraph nor a line of state per row.
    expect(text).not.toContain("text-muted-foreground");
    expect(text).not.toMatch(/by hand|Waiting for you|not signed in yet|tap Added/);
    expect(text).toContain(JSON.stringify(copy("AD2")));
  });
});
