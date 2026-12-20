// Lane 71760, finding 71724 F7: `invite.mjs --revoke <id>` with an id no users row has reports that it
// withdrew nothing and exits 1, naming a request id as one, instead of printing `withdrew <id>` with exit 0.
// A real invite is still withdrawn. Harness: tests/lane71724-invite-script-states.test.ts's.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../scripts/invite.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";
import { scriptedPlatform, type Scripted } from "./lane71724-script-deps";

// converge/final types the .mjs through allowJs: called as tests/lane71724-invite-script-states.test.ts
// calls it (lane 71758).
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let sp: Scripted;
const q = async (sql: string) => (await db.raw().execute(sql)).rows;

beforeEach(async () => {
  db = freshAppDb();
  sp = scriptedPlatform(db.url);
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71760-auth-secret-0123456789");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
});
afterEach(() => {
  db.close();
  sp.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function request(email: string): Promise<string> {
  const r = await createJoinRequest({ email, name: "", agreed: true, now: Date.now() });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}

describe("71724 F7: --revoke with an id that names no user", () => {
  it("a pending request's id: exit 1, says it is a request id and points at --decline; the request stays pending", async () => {
    const rid = await request("x@example.com");
    sp.logs.length = 0;
    expect(await invite(["--revoke", rid], sp.deps())).toBe(1);
    expect(sp.logs).toEqual([
      `not withdrawn: ${rid} is a request id (pending), not a uid. --revoke takes the uid --list shows; --decline ${rid} removes a pending request`,
    ]);
    expect(await q("SELECT status FROM requests")).toEqual([{ status: "pending" }]);
  });

  it("an id nothing has: exit 1, `not withdrawn: no user <id>`", async () => {
    sp.logs.length = 0;
    expect(await invite(["--revoke", "zzzzzzzzzzzz"], sp.deps())).toBe(1);
    expect(sp.logs).toEqual(["not withdrawn: no user zzzzzzzzzzzz"]);
  });

  it("an approved invite's uid is still withdrawn, and a second --revoke of it says there is no such user", async () => {
    const rid = await request("y@example.com");
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const [{ uid }] = await q("SELECT uid FROM users WHERE is_admin = 0");
    sp.logs.length = 0;
    expect(await invite(["--revoke", String(uid)], sp.deps())).toBe(0);
    expect(sp.logs).toEqual([`withdrew ${uid}`]);
    expect(await invite(["--revoke", String(uid)], sp.deps())).toBe(1);
    expect(sp.logs.at(-1)).toBe(`not withdrawn: no user ${uid}`);
  });
});
