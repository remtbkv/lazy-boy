// Lane 70631 (hand mutants over the request routes): what /api/sync promises after its gate and no
// test held. Stubs as in tests/lane70162-sync-route-pins.test.ts.
// - 70631-8 (mutant SY1): a POST without a usable tzoffset cookie writes no offset
//   (src/app/api/sync/route.ts `Number(...)` then `if (Number.isFinite(offset))`). Without
//   the check, `Number(undefined)` is NaN and setUserTzOffset(NaN) writes "NaN" over the stored
//   offset, which parseTzOffset (src/lib/db.ts) reads back as null, so the Home payload's day
//   buckets fall back to HOME_TZ until a POST with the cookie comes.
// - 70631-9 (mutant SY4) pinned the route's own harvest client, labeled "onload-sync". Lane 71710
//   (converge/final): production's route harvests nothing itself; the cron's step builds the
//   client, fail-fast and labeled `harvest:<trigger>` (sync/step.ts), so the case is pinned there
//   by reading the source.
import { readFileSync } from "node:fs";
import { pagePost } from "./page-user";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tzCookie: undefined as string | undefined,
  tzWrites: [] as number[],
}));

vi.mock("@/lib/require-user", () => ({
  requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }),
}));
vi.mock("@/lib/budget/mode", () => ({ currentMode: async () => "normal" }));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    setUserTzOffset: async (m: number) => {
      state.tzWrites.push(m);
    },
    setUserTz: async () => {},
  }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "tzoffset" && state.tzCookie !== undefined ? { value: state.tzCookie } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/sync/tick-deps", () => ({ liveTickDeps: () => ({}) }));
vi.mock("@/lib/sync/tick", () => ({ runOpenApp: async () => ({ ran: true, outcome: "harvested", trigger: null }) }));

const { POST: sync } = await import("@/app/api/sync/route");
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("/api/sync pins (lane 70631)", () => {
  beforeEach(() => {
    state.tzCookie = undefined;
    state.tzWrites = [];
  });

  it("70631-8 (SY1): no tzoffset cookie, or one that is not a number, writes no offset", async () => {
    for (const v of [undefined, "abc", "300"]) {
      state.tzCookie = v;
      expect((await sync(pagePost("/api/sync", "aaaaaaaaaaaa"))).status).toBe(200);
    }
    await settle();
    expect(state.tzWrites).toEqual([300]);
  });

  it("70631-9 (SY4): the harvest's client is the user's fail-fast one, labeled by its trigger (step.ts)", () => {
    const src = readFileSync(new URL("../src/lib/sync/step.ts", import.meta.url), "utf8");
    // The step's own "tick" client since lane 71789 (71784 F2): it fails fast and never sleeps on a 429.
    expect(src).toContain("spotifyClient(ctx.uid, ctx.token, \"tick\", `harvest:${trigger}`)");
  });
});
