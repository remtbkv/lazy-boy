// Lane 70162 (hand mutants over src/app/api/): what /api/sync (the open tab's history sync)
// promises in its own comments and no test held. Red on one mutant of src/app/api/sync/route.ts each:
//   M61  the tzoffset cookie is clamped to [-720, 840] minutes before it is stored (:37);
//   M62  a harvest skipped on the cooldown is not ledgered as the tab's burn (:48-50);
//   M63  a Spotify 429 answers 200 `skipped: "rate-limited"`, never a 500 to the background poll (:53-55).
// Stubs as in tests/budget-routes.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tzCookie: undefined as string | undefined,
  tzWrites: [] as number[],
  ledger: [] as string[],
  harvest: "added" as "added" | "cooldown" | "429" | "500",
  SpotifyError: class SpotifyError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: state.SpotifyError,
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({}),
}));
vi.mock("@/lib/db", () => ({
  getBudgetMode: async () => "normal",
  forUser: () => ({
    setUserTzOffset: async (m: number) => {
      state.tzWrites.push(m);
    },
    getLastSync: async () => null,
    ledgerSyncCall: async (kind: string) => {
      state.ledger.push(kind);
    },
    acquireLock: async () => "owner",
  }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "tzoffset" && state.tzCookie !== undefined ? { value: state.tzCookie } : undefined) }),
}));
vi.mock("@/lib/sync/history", () => ({
  syncRecentPlays: async () => {
    if (state.harvest === "cooldown") return { added: 0, skipped: "cooldown" };
    if (state.harvest === "429") throw new state.SpotifyError(429, "Spotify is rate-limiting — try again shortly.");
    if (state.harvest === "500") throw new state.SpotifyError(500, "Spotify 500");
    return { added: 1 };
  },
}));

const { POST: sync } = await import("@/app/api/sync/route");
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("/api/sync (lane 70162)", () => {
  beforeEach(() => {
    state.tzCookie = undefined;
    state.tzWrites = [];
    state.ledger = [];
    state.harvest = "added";
  });

  it("M61: a tzoffset cookie outside [-720, 840] is stored clamped", async () => {
    for (const v of ["5000", "-5000", "300"]) {
      state.tzCookie = v;
      expect((await sync()).status).toBe(200);
    }
    await settle();
    expect(state.tzWrites).toEqual([840, -720, 300]);
  });

  it("M62: a harvest skipped on the cooldown is not ledgered; one that ran is", async () => {
    state.harvest = "cooldown";
    expect(await (await sync()).json()).toMatchObject({ ok: true, added: 0, skipped: "cooldown" });
    state.harvest = "added";
    await sync();
    await settle();
    expect(state.ledger).toEqual(["sync_onload"]);
  });

  it("M63: a Spotify 429 answers 200 skipped rate-limited, never a 500", async () => {
    state.harvest = "429";
    const res = await sync();
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 200,
      body: { ok: true, skipped: "rate-limited" },
    });
  });

  it("control: another Spotify failure is a 500", async () => {
    state.harvest = "500";
    expect((await sync()).status).toBe(500);
  });
});
