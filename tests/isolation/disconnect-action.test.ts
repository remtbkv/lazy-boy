// Disconnect's action through the real Auth.js (src/app/(app)/actions.ts disconnectAction; PLAN.md §12.3):
// a friend's deletion job whose checks could not run (Turso's Platform API down) answers `pending: check`
// having changed nothing, so the action answers the error and the person stays signed in. Lane 0513's
// action took any pending for a start and signed them out to a page saying the account was closed
// (lane 0514's finding 2; lane 0516 found the wiring held only by the generated AUTHZ.md).
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { become, installSpotify, seedRem } from "./authz-harness";

// Loaded after the harness has set the environment, and here rather than in the test, so their
// transform is not timed with it.
const { auth } = await import("@/lib/auth");
const { disconnectAction } = await import("@/app/(app)/actions");
const { appDatabaseUrl } = await import("@/lib/app-db");

const B = "bbbbbbbbbbbb"; // friend B's uid in the harness, with a row and a token row (seedRem)

beforeAll(() => installSpotify());
beforeEach(async () => {
  vi.stubEnv("SIGNUPS", "invite");
  await seedRem();
  await become("friendB");
});
afterEach(() => {
  vi.unstubAllEnvs();
  installSpotify();
});

describe("Disconnect when the deletion job's checks cannot run", () => {
  it("answers the error, changes nothing, and keeps the person signed in", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "platform-test");
    const harness = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.turso.tech/")) return Response.json({ error: "unavailable" }, { status: 503 });
      return harness(input, init);
    });
    expect((await auth())?.uid).toBe(B);

    const fd = new FormData();
    fd.set("confirm", "disconnect");
    // The uid the page renders for the session (disconnect-form.tsx), as the form posts it.
    const formUid = (await (await import("@/lib/auth")).auth().catch(() => null))?.uid;
    if (formUid) fd.set("uid", formUid);
    const out = await disconnectAction(fd).catch((e: unknown) => e);
    expect(out).toEqual({ ok: false, error: "Couldn't disconnect just now, and nothing was changed. Try again in a few minutes." });

    // Still signed in: the same cookie names B, whose row, session epoch and grant are as they were.
    expect((await auth())?.uid).toBe(B);
    const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
    try {
      const rows = async (sql: string) => (await app.execute({ sql, args: [B] })).rows.map((r) => ({ ...r }));
      expect(await rows("SELECT status, session_epoch FROM users WHERE uid = ?")).toEqual([{ status: "active", session_epoch: 0 }]);
      expect(await rows("SELECT count(*) AS n FROM user_tokens WHERE uid = ?")).toEqual([{ n: 1 }]);
      expect(await rows("SELECT code FROM events WHERE uid = ?")).toEqual([{ code: "deletion-stalled" }]);
    } finally {
      app.close();
    }
  });
});
