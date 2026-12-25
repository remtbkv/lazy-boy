// Lane 70162 (hand mutants over src/app/api/): what /api/sync (the open tab's history sync)
// promises in its own comments and no test held. Red on one mutant of src/app/api/sync/route.ts each:
//   M61  the tzoffset cookie is clamped to [-720, 840] minutes before it is stored;
//   M62  a harvest skipped on the cooldown is not ledgered as the tab's burn;
//   M63  a Spotify 429 answers 200 `skipped: "rate-limited"`, never a 500 to the background poll.
//
// Lane 71710 (converge/final): production's route runs the cron's own step (sync/tick.ts
// runOpenApp) and harvests nothing itself, so the stubs are its dependencies now: the gate, the
// budget mode, the user's store, the cookie jar and runOpenApp. M61 and the 500 control hold as
// written. M62 and M63 moved with the harvest: the step books the call only when it harvests
// (tick-deps.ts) and classifies a 429 as the step's "rate-limited" outcome (step.ts), which the
// route answers with a 200; the 429 case here pins that answer at the route.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";

const state = vi.hoisted(() => ({
  tzCookie: undefined as string | undefined,
  tzWrites: [] as number[],
  step: "ran" as "ran" | "rate-limited" | "throw",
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
vi.mock("@/lib/sync/tick", () => ({
  runOpenApp: async () => {
    if (state.step === "throw") throw new Error("store blip");
    return { ran: true, outcome: state.step === "rate-limited" ? "rate-limited" : "harvested", trigger: null };
  },
}));

const { POST: sync } = await import("@/app/api/sync/route");
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("/api/sync (lane 70162)", () => {
  beforeEach(() => {
    state.tzCookie = undefined;
    state.tzWrites = [];
    state.step = "ran";
  });

  it("M61: a tzoffset cookie outside [-720, 840] is stored clamped", async () => {
    for (const v of ["5000", "-5000", "300"]) {
      state.tzCookie = v;
      expect((await sync(pagePost("/api/sync", "aaaaaaaaaaaa"))).status).toBe(200);
    }
    await settle();
    expect(state.tzWrites).toEqual([840, -720, 300]);
  });

  it("M63: a step whose harvest met a 429 answers 200 with its outcome, never a 500", async () => {
    state.step = "rate-limited";
    const res = await sync(pagePost("/api/sync", "aaaaaaaaaaaa"));
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 200,
      body: { ok: true, ran: true, outcome: "rate-limited" },
    });
  });

  it("control: a step that throws is a 500", async () => {
    state.step = "throw";
    expect((await sync(pagePost("/api/sync", "aaaaaaaaaaaa"))).status).toBe(500);
  });
});
