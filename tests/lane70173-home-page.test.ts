// Lane 70173 (hand-mutant pass over the page loaders). Home's loader at 10067ca had no test past
// its gate (authz-registry invokes it): the fall-through to the inline path when the payload read
// fails, the inline path's day window (db.ts HOME_DAILY_DAYS = 14, the payload's own) and opening
// day (the newest day with plays, else today on the reader's clock: tz is minutes to ADD to UTC,
// src/lib/tz.ts), the rate-limit and capture notices while Spotify's cooldown holds, and the
// greeting's first name. Each case names the mutant it kills.
//
// The real HomePage; the user's store, the cooldown, auth() and tz are mocked with fixed answers
// (no store, no Spotify). The page is not rendered: the test reads the props it hands to its
// children and the h1's text.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeLines, type HomeStatus } from "@/lib/home-status";

const state = vi.hoisted(() => ({
  tz: 0,
  name: "Rem Turatbekov" as string | null,
  cooldownUntil: 0,
  payload: (async () => null) as () => Promise<unknown>,
  // Lane 71486: the segment manifest read beside the payload.
  manifest: (async () => ({ epoch: "e1", segments: [] })) as () => Promise<unknown>,
  daily: [] as { day: string }[],
  calls: [] as string[],
}));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { name: state.name } }) }));
// Lane 71548 (7806-5): the page also reads the cookie alone for the times it renders.
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => state.tz, cookieTzOffsetMinutes: async () => state.tz, tzDayZone: async () => state.tz }));
// Lane 71710 (converge): production reads capture and the recently-played cooldown from the app
// database in one statement (capture-read.ts), where main read getCaptureHealth and
// getSpotifyCooldownUntil from the user's store.
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({
    health: { ok: false, staleForMs: 3_600_000, reason: "stale" },
    rpCooldownUntil: state.cooldownUntil,
  }),
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  const store = {
    getHomePayload: () => state.payload(),
    getCurrentHomePayload: () => state.payload(),
    getHistoryManifest: () => state.manifest(),
    getDailyStats: async (tz: number, days: number) => {
      state.calls.push(`getDailyStats(${tz}, ${days})`);
      return state.daily;
    },
    getAllTimeStats: async () => ({ plays: 0, durationMs: 0, since: null }),
    getPlaysByDay: async (day: string, tz: number) => {
      state.calls.push(`getPlaysByDay(${day}, ${tz})`);
      return [];
    },
    rebuildHomePayload: async () => {},
  };
  return { ...real, forUser: () => store };
});

type El = ReactElement<Record<string, unknown> & { children?: unknown }>;
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) all(n, out);
    return out;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const el = node as El;
  out.push(el);
  all(el.props?.children, out);
  return out;
}
const named = (root: unknown, name: string) =>
  all(root).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

// The page hands HomeNotices the status and its render time (lane 71792, 71787-3); homeLines is what
// its first render shows.
const lines = (root: unknown) => {
  const n = named(root, "HomeNotices");
  return homeLines(n?.props.status as HomeStatus, n?.props.renderedAt as number);
};

async function home() {
  const { default: HomePage } = await import("@/app/(app)/home/page");
  return HomePage();
}

describe("70173: Home's loader", () => {
  afterEach(() => {
    state.tz = 0;
    state.cooldownUntil = 0;
    state.payload = async () => null;
    state.daily = [];
    state.calls = [];
    vi.restoreAllMocks();
  });

  it("a failed payload read falls through to the inline path, which reads the payload's 14 days and opens the newest day with plays (H1, H4, H6)", async () => {
    state.payload = async () => {
      throw new Error("store hiccup");
    };
    state.daily = [{ day: "2026-12-08" }, { day: "2026-12-07" }];
    const root = await home();
    const den = named(root, "DenHome");
    console.log(`[70173 home inline] calls=${JSON.stringify(state.calls)} initialDay=${den?.props.initialDay}`);
    expect(state.calls[0]).toBe("getDailyStats(0, 14)");
    expect(den?.props.initialDay).toBe("2026-12-08");
  });

  it("no plays yet: the opening day is today on the reader's clock (tz +720) (H5)", async () => {
    state.tz = 720;
    const root = await home();
    const expected = new Date(Date.now() + 720 * 60_000).toISOString().slice(0, 10);
    const den = named(root, "DenHome");
    console.log(`[70173 home today] initialDay=${den?.props.initialDay} expected=${expected}`);
    expect(den?.props.initialDay).toBe(expected);
  });

  it("while Spotify's cooldown holds, the rate-limit notice gets its end and the capture notice is held back (H2, H3)", async () => {
    state.cooldownUntil = Date.now() + 10 * 60_000;
    const root = await home();
    const { until, health } = lines(root);
    console.log(`[70173 home cooldown] until=${until} health=${JSON.stringify(health)}`);
    expect(until).toBe(state.cooldownUntil);
    expect(health).toBeNull();
  });

  it("control: with no cooldown, no rate-limit notice and the capture notice shows", async () => {
    state.cooldownUntil = Date.now() - 60_000;
    const { until, health } = lines(await home());
    expect(until).toBe(0);
    expect(health).toEqual({ ok: false, staleForMs: 3_600_000, reason: "stale" });
  });

  // Lane 70329: a control no H1-H7 mutant reaches (the "no cooldown" control above pairs with
  // H2 and H3 and goes red on them).
  it("control: a stored payload renders as is, with no inline read", async () => {
    const payload = {
      daily: [{ day: "2026-12-05" }],
      allTime: { plays: 3, durationMs: 600_000, since: "2026-01-01" },
      initialDay: "2026-12-05",
      initialTracks: [],
    };
    state.payload = async () => payload;
    const root = await home();
    const den = named(root, "DenHome");
    expect(state.calls).toEqual([]);
    expect(den?.props.initialDay).toBe("2026-12-05");
    expect(den?.props.daily).toBe(payload.daily);
    expect(den?.props.allTime).toEqual(payload.allTime);
  });

  it("lane 71486: the segment manifest rides the page to DenHome; a failed read hands null and the page still renders", async () => {
    const manifest = { epoch: "e1", segments: [["2026-12", 4, 9], ["catalog", 1, 3]] };
    state.manifest = async () => manifest;
    expect(named(await home(), "DenHome")?.props.manifest).toBe(manifest);
    state.manifest = async () => {
      throw new Error("store down");
    };
    const den = named(await home(), "DenHome");
    expect(den?.props.manifest).toBeNull();
    expect(den?.props.initialDay).toBeTruthy();
    state.manifest = async () => ({ epoch: "e1", segments: [] });
  });

  it("the greeting uses the first name (H7)", async () => {
    const raw = readFileSync(path.join(process.cwd(), "src/content/greetings.md"), "utf8");
    const lines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[-*]\s+/.test(l))
      .map((l) => l.replace(/^[-*]\s+/, "").trim())
      .filter(Boolean);
    const i = lines.findIndex((l) => l.includes("{name}"));
    vi.spyOn(Math, "random").mockReturnValue((i + 0.5) / lines.length);
    const root = await home();
    const h1 = all(root).find((e) => e.type === "h1");
    // production's h1 holds <StableText text={greeting} /> (2bc26885)
    const text = named(h1?.props.children, "StableText")?.props.text;
    console.log(`[70173 home greeting] h1="${text}"`);
    expect(text).toBe(lines[i].replace("{name}", "Rem"));
  });

  // Lane 70675 (finding 70669-1): lane70633-lock-viewport-mutant-gaps pins the component, and
  // nothing pinned that Home mounts it. Red when page.tsx drops `<LockViewport />`, with or
  // without its import.
  it("Home mounts the viewport lock (70669-1)", async () => {
    expect(named(await home(), "LockViewport")).toBeDefined();
  });
});
