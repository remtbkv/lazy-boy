// Lane 71760, finding 71724 F2: one client holds at most one waiting request, so a visitor's burst cannot
// fill the app-wide queue and lock friends on other networks out of the form. A client is the network of
// the first X-Forwarded-For entry (IPv4 whole, IPv6 by its /64), stored as a keyed hash in requests.client_key
// (app schema step 3) and dropped when invite.mjs approves the request.
// Harness: tests/lane71724-join-surface.test.ts's and tests/lane71724-script-deps.ts.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureAppSchema, JOIN_PENDING_CAP } from "@/lib/app-db";
import { APP_SCHEMA_VERSION, appSchemaBatches } from "@/lib/app-schema";
import { clientNetwork, joinClientKey } from "@/lib/join-client";
import { REQUEST_COOKIE, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../scripts/invite.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";
import { scriptedPlatform } from "./lane71724-script-deps";

// converge/final types the .mjs through allowJs: called as tests/lane71724-invite-script-states.test.ts
// calls it (lane 71758).
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());

const SECRET = "lane71760-auth-secret-0123456789abcdef";
const HOUR = 3_600_000;
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const count = async () => Number((await q("SELECT count(*) AS n FROM requests"))[0].n);

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function post(email: string, xff?: string) {
  const { POST } = await import("@/app/api/join/route");
  return POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: `email=${encodeURIComponent(email)}&agree=on`,
      headers: { "content-type": "application/x-www-form-urlencoded", ...(xff === undefined ? {} : { "x-forwarded-for": xff }) },
    }),
  );
}
const ridOf = (r: Response) => {
  const c = r.headers.get("set-cookie");
  return c ? verifyRequestCookie(c.split(";")[0].slice(REQUEST_COOKIE.length + 1), Date.now()) : null;
};

describe("clientNetwork: the network an X-Forwarded-For names (known answers)", () => {
  const cases: [string | null, string | null][] = [
    ["203.0.113.7", "4:203.0.113.7"],
    ["203.0.113.7, 10.0.0.1, 10.0.0.2", "4:203.0.113.7"],
    [" 203.0.113.7:51234", "4:203.0.113.7"],
    ["::ffff:203.0.113.7", "4:203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "6:2001:db8:1:2"],
    ["2001:0DB8:0001:0002::9", "6:2001:db8:1:2"],
    ["[2001:db8:1:2::1]:443", "6:2001:db8:1:2"],
    ["2001:db8::1", "6:2001:db8:0:0"],
    ["::1", "6:0:0:0:0"],
    ["::", "6:0:0:0:0"],
    ["fe80::1%en0", "6:fe80:0:0:0"],
    ["64:ff9b::192.0.2.1", "6:64:ff9b:0:0"],
    ["2001:db8:1:2:3:4:192.0.2.1", "6:2001:db8:1:2"],
    ["1:2:3:4:5:6:7::", "6:1:2:3:4"],
    [null, null],
    ["", null],
    ["unknown", null],
    ["999.1.1.1", null],
    ["1.2.3", null],
    ["2001:db8::1::2", null],
    ["evil.example", null],
  ];
  for (const [xff, want] of cases) it(JSON.stringify(xff), () => expect(clientNetwork(xff)).toBe(want));
});

describe("joinClientKey", () => {
  it("one key per network, under the secret, holding no address", () => {
    const k = joinClientKey("2001:db8:1:2::1");
    expect(k).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(joinClientKey("2001:db8:1:2:ffff::9")).toBe(k);
    expect(joinClientKey("2001:db8:1:3::1")).not.toBe(k);
    expect(joinClientKey("203.0.113.7")).not.toBe(joinClientKey("203.0.113.8"));
    expect(joinClientKey("203.0.113.7", "another-secret")).not.toBe(joinClientKey("203.0.113.7"));
    expect(joinClientKey("203.0.113.7", "")).toBeNull();
    expect(joinClientKey("not an address")).toBeNull();
    expect(joinClientKey("203.0.113.7")).not.toContain("203");
  });
});

describe("71724 F2: one waiting request per client", () => {
  it("a client's second request is refused (waiting) and stores nothing; another network's is stored", async () => {
    expect((await post("one@example.com", "198.51.100.7")).headers.get("location")).toBe("/join");
    const second = await post("two@example.com", "198.51.100.7, 10.0.0.1");
    expect(second.headers.get("location")).toBe("/join?error=waiting");
    expect(second.headers.get("set-cookie")).toBeNull();
    expect(await count()).toBe(1);
    expect((await post("friend@example.com", "192.0.2.44")).headers.get("location")).toBe("/join");
    expect(await count()).toBe(2);
  });

  it("an IPv6 /64 is one client", async () => {
    expect((await post("one@example.com", "2001:db8:1:2::1")).headers.get("location")).toBe("/join");
    expect((await post("two@example.com", "2001:db8:1:2:abcd::99")).headers.get("location")).toBe("/join?error=waiting");
    expect((await post("three@example.com", "2001:db8:1:3::1")).headers.get("location")).toBe("/join");
  });

  it("the row keeps the key, not the address; a request with no address keeps NULL and has no per-client limit", async () => {
    await post("one@example.com", "198.51.100.7");
    await post("two@example.com");
    await post("three@example.com");
    expect(await q("SELECT email, client_key FROM requests ORDER BY email")).toEqual([
      { email: "one@example.com", client_key: joinClientKey("198.51.100.7") },
      { email: "three@example.com", client_key: null },
      { email: "two@example.com", client_key: null },
    ]);
    expect(JSON.stringify(await q("SELECT * FROM requests"))).not.toContain("198.51");
  });

  it("the per-client refusal is the one a new address from that client gets, for an address already asked for too", async () => {
    await post("one@example.com", "198.51.100.7");
    expect((await post("one@example.com", "198.51.100.7")).headers.get("location")).toBe("/join?error=waiting");
    expect((await post("new@example.com", "198.51.100.7")).headers.get("location")).toBe("/join?error=waiting");
    // From another network the taken address gets the decoy answer, as a new address gets /join.
    expect((await post("one@example.com", "192.0.2.44")).headers.get("location")).toBe("/join");
  });

  it("once Rem approves the request, the key is dropped and the client may ask again", async () => {
    const sp = scriptedPlatform(db.url);
    try {
      const rid = ridOf(await post("one@example.com", "198.51.100.7"))!;
      expect(await invite(["--approve", rid], sp.deps())).toBe(0);
      expect(await q("SELECT status, client_key FROM requests WHERE id = :r", { r: rid })).toEqual([{ status: "approved", client_key: null }]);
      expect((await post("two@example.com", "198.51.100.7")).headers.get("location")).toBe("/join");
    } finally {
      sp.cleanup();
    }
  });

  it("many networks still meet the app-wide caps", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    for (let i = 0; i < JOIN_PENDING_CAP + 4; i++) {
      vi.setSystemTime(start + i * HOUR);
      await post(`p${i}@example.com`, `203.0.113.${i}`);
    }
    expect(await count()).toBe(JOIN_PENDING_CAP);
  });
});

describe("app schema step 3", () => {
  it("a database at step 2 with a pending request opens at the code's version with the row intact and no key", async () => {
    // Its own file: the one beforeEach opened is already at the code's version.
    const dir = mkdtempSync(path.join(tmpdir(), "lane71760-step2-"));
    const c = createClient({ url: `file:${path.join(dir, "app.db")}`, intMode: "number" });
    try {
      for (const batch of appSchemaBatches(0, 0).slice(0, 2)) await c.batch(batch, "write");
      await c.execute(`INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version)
                       VALUES ('abcdefghijkl', 'old@example.com', 'A friend', 'pending', 1, 1, 'v')`);
      await ensureAppSchema(c, true);
      const meta = Object.fromEntries((await c.execute("SELECT key, value FROM app_meta")).rows.map((r) => [r.key, r.value]));
      expect(APP_SCHEMA_VERSION).toBe(8); // step 5 on converge: 71805 tab_at is 3, 71738 row 7 index is 4; 6 the friend tables (FRIENDS.md); 7 friend_reads.stale_at (lane 72716); 8 friend_queue.clock_at (lane 72730)
      expect(meta).toEqual({ schema_version: "8", min_reader: "1" });
      expect((await c.execute("SELECT id, email, client_key FROM requests")).rows.map((r) => ({ ...r }))).toEqual([
        { id: "abcdefghijkl", email: "old@example.com", client_key: null },
      ]);
    } finally {
      c.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
