// Lane 71766, finding 71723-1: once one of the form's limits is spent, the insert stores nothing
// for any address, so the answer must not depend on the address. Before, "duplicate" came first,
// and with the hour's five requests spent a stranger could ask about any address any number of
// times: "duplicate" for one with an open request, "busy" for one without, nothing stored.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, JOIN_PENDING_CAP, JOIN_PER_HOUR } from "@/lib/app-db";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.now();
const HOUR = 3_600_000;
const TARGET = "target@example.com";
const OTHER = "nobody@example.com";
let db: ReturnType<typeof freshAppDb>;
const count = async () => Number((await db.raw().execute("SELECT count(*) AS n FROM requests")).rows[0].n);
const ask = (email: string, now: number) => createJoinRequest({ email, name: "", agreed: true, now });

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

describe("finding 71723-1: a spent limit answers every address alike", () => {
  it("the hour's five spent: the open address and an unknown one both get busy, nothing stored", async () => {
    expect((await ask(TARGET, NOW - 2 * HOUR)).ok).toBe(true);
    for (let i = 0; i < JOIN_PER_HOUR; i++) expect((await ask(`throwaway${i}@example.com`, NOW + i)).ok).toBe(true);
    const before = await count();
    for (let i = 0; i < 3; i++) {
      expect(await ask(TARGET, NOW + 100 + i)).toEqual({ ok: false, reason: "busy" });
      expect(await ask(OTHER, NOW + 200 + i)).toEqual({ ok: false, reason: "busy" });
    }
    expect(await count()).toBe(before);
  });

  it("the waiting cap reached: both get waiting", async () => {
    expect((await ask(TARGET, NOW)).ok).toBe(true);
    for (let i = 1; i < JOIN_PENDING_CAP; i++) expect((await ask(`p${i}@example.com`, NOW + i * HOUR)).ok).toBe(true);
    expect(await ask(TARGET, NOW + 99 * HOUR)).toEqual({ ok: false, reason: "waiting" });
    expect(await ask(OTHER, NOW + 99 * HOUR)).toEqual({ ok: false, reason: "waiting" });
    expect(await count()).toBe(JOIN_PENDING_CAP);
  });

  it("six places held (SEATS 6 since 71775): both get full", async () => {
    expect((await ask(TARGET, NOW)).ok).toBe(true);
    for (const [i, status] of ["active", "invited", "needs_reconnect", "disabled", "active"].entries()) {
      await seedUser(db.raw(), { uid: `${"bcdef"[i]}`.repeat(12), status });
    }
    expect(await ask(TARGET, NOW + 1)).toEqual({ ok: false, reason: "full" });
    expect(await ask(OTHER, NOW + 1)).toEqual({ ok: false, reason: "full" });
    expect(await count()).toBe(1);
  });

  it("with no limit spent, a second request for an open address is still told duplicate", async () => {
    expect((await ask(TARGET, NOW)).ok).toBe(true);
    expect(await ask("Target@Example.com", NOW + 1)).toEqual({ ok: false, reason: "duplicate" });
    expect(await count()).toBe(1);
  });
});
