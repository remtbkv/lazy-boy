// Lane 70404 (hand mutants over src/app/api/playlists/describe/route.ts): behavior the 70290 route
// tests never told apart from a mutant. Same harness as tests/lane70290-describe-route.test.ts: the
// real gate over a mocked auth(), the real store (the throwaway SQLite file), a captured global
// fetch standing in for the model. No test reaches Anthropic or Spotify; the key is not real.
//   - the text limit's boundary (300 characters pass) and the trim of what is sent;
//   - the daily cap counts the UTC day, whatever the user's zone (the 429 says "midnight UTC");
//   - the date the model reads and the rule's date windows are the user's zone (tzoffset);
//   - a store failure on the count answers 503 and calls no model;
//   - the describe_playlist ledger row: its reader name and 2 rows per row the loaders returned;
//   - the preview shows 20 rows and hands Create every picked uri.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import type { Track } from "@/lib/spotify";

const state = vi.hoisted(() => ({
  tz: "0" as string | null,
  failBump: false,
  pending: [] as (() => unknown)[],
  loaders: [] as { rowsRead(): number }[],
}));

vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return { auth: async () => ({ user: {}, uid: ownerUid(), admin: true }) };
});
// after() callbacks are held and run by the test (the ledger row is written in one).
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void state.pending.push(fn) }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "tzoffset" && state.tz !== null ? { value: state.tz } : undefined) }),
}));
vi.mock("@/lib/budget/mode", () => ({ currentMode: async () => "normal" }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const s = real.forUser(uid);
      return state.failBump
        ? { ...s, bumpDescribeCalls: async () => { throw new Error("store blip"); } }
        : s;
    },
  };
});
vi.mock("@/lib/ai/describe-run", async (orig) => {
  const real = await orig<typeof import("@/lib/ai/describe-run")>();
  return {
    ...real,
    storeLoaders: (store: Parameters<typeof real.storeLoaders>[0]) => {
      const l = real.storeLoaders(store);
      state.loaders.push(l);
      return l;
    },
  };
});

const { POST } = await import("@/app/api/playlists/describe/route");
const { MAX_TEXT_CHARS } = await import("@/lib/ai/rule");
const { systemPrompt } = await import("@/lib/ai/prompt");
const { describePlaylistRows } = await import("@/lib/read-costs");
const { ledgerAdd } = await import("@/lib/db");
// The first open builds the schema, so setCount's raw INSERT finds meta whichever case runs first (70485-3).
await ownerStore().getLastSync();

let bodies: string[] = [];
function model(input: unknown) {
  bodies = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
    bodies.push(String(init.body));
    return Response.json({ content: [{ type: "tool_use", id: "t", name: "playlist_rule", input }] });
  });
}
const UNSUPPORTED = { unsupported: { asked_for: "energy" } };
const post = (text: string) =>
  POST(new Request("http://127.0.0.1:3000/api/playlists/describe", { method: "POST", body: JSON.stringify({ text }) }));

const raw = () => createClient({ url: process.env.TURSO_DATABASE_URL as string, intMode: "number" });
async function setCount(day: string, n: number) {
  const c = raw();
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES ('ai_describe_calls', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [JSON.stringify({ day, n })],
  });
  c.close();
}
async function flushAfter() {
  const fns = state.pending.splice(0);
  for (const f of fns) await f();
}
async function ledger(): Promise<{ calls: number; rows: number }> {
  const c = raw();
  const r = await c.execute({
    sql: "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    args: ["describe_playlist"],
  });
  c.close();
  return { calls: Number(r.rows[0].calls), rows: Number(r.rows[0].rows) };
}

const track = (i: number, durationMs = 400_000): Track => ({
  id: `g70404t${i}`, title: `Glimmerwick Song ${i}`, artist: "Tessaly Varn", uri: `spotify:track:g70404t${i}`,
  album: "Ombrelune", albumImage: null, durationMs,
});

beforeEach(() => {
  state.tz = "0";
  state.failBump = false;
  state.pending = [];
  state.loaders = [];
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await flushAfter();
  const c = raw();
  await c.execute("DELETE FROM meta WHERE key = 'ai_describe_calls'").catch(() => {});
  c.close();
});

describe("70404 route: the text limits", () => {
  it(`exactly ${MAX_TEXT_CHARS} characters reach the model; one more is refused (mutants R6, R7)`, async () => {
    model(UNSUPPORTED);
    const at = "high energy songs " + "x".repeat(MAX_TEXT_CHARS - "high energy songs ".length);
    expect(at).toHaveLength(MAX_TEXT_CHARS);
    expect((await post(at)).status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect((await post(at + "x")).status).toBe(400);
    expect(bodies).toHaveLength(1);
  });

  it("the model gets the typed words trimmed (mutant R8)", async () => {
    model(UNSUPPORTED);
    expect((await post("   high energy songs \n ")).status).toBe(200);
    expect(JSON.parse(bodies[0]).messages).toEqual([{ role: "user", content: "high energy songs" }]);
  });
});

describe("70404 route: the user's zone and the UTC cap day", () => {
  it("the cap counts the UTC day even where the user's day has already turned (mutant R9)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T23:30:00.000Z")); // 2026-12-11 13:30 at UTC+14
    state.tz = "840";
    await setCount("2026-12-10", 20);
    model(UNSUPPORTED);
    const res = await post("high energy songs");
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/midnight UTC/);
    expect(bodies).toEqual([]);
  });

  it("control: a count from the previous UTC day does not block", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T23:30:00.000Z"));
    state.tz = "840";
    await setCount("2026-12-09", 20);
    model(UNSUPPORTED);
    expect((await post("high energy songs")).status).toBe(200);
  });

  it("the model reads today in the user's zone, ahead of and behind UTC (mutants R13, R14)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T23:30:00.000Z"));
    state.tz = "840";
    model(UNSUPPORTED);
    await post("high energy songs");
    expect(JSON.parse(bodies[0]).system).toBe(systemPrompt("2026-12-11"));

    vi.setSystemTime(new Date("2026-12-11T02:00:00.000Z"));
    state.tz = "-300";
    model(UNSUPPORTED);
    await post("high energy songs");
    expect(JSON.parse(bodies[0]).system).toBe(systemPrompt("2026-12-10"));
  });

  it("the rule's date windows are the user's days (mutant R18)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
    const t = track(90);
    await ownerStore().recordPlays([{
      trackId: t.id, name: t.title, artist: t.artist, uri: t.uri, album: t.album ?? null, albumImage: null,
      durationMs: t.durationMs ?? null, playedAt: "2026-12-10T20:00:00.000Z", contextType: null, contextUri: null,
    }]);
    const rule = {
      source: { kind: "history" },
      filters: [
        { type: "text", field: "title", match: "contains", value: "glimmerwick song 90" },
        { type: "last_played", from: "2026-12-10", to: "2026-12-10" },
      ],
      limit: 10,
    };
    const text = "history songs called glimmerwick song 90 last played on december 10";
    // 20:00 UTC on Dec 10 is 04:00 on Dec 11 at UTC+8: not last played on the user's Dec 10.
    state.tz = "480";
    model(rule);
    let res = await post(text);
    expect(res.status).toBe(200);
    expect((await res.json()).count).toBe(0);
    // Control: at UTC it was Dec 10.
    state.tz = "0";
    model(rule);
    res = await post(text);
    expect(res.status).toBe(200);
    expect((await res.json()).count).toBe(1);
  });
});

describe("70404 route: a store failure on the count", () => {
  it("answers 503 and calls no model (mutant R12)", async () => {
    state.failBump = true;
    model(UNSUPPORTED);
    const res = await post("high energy songs");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/Couldn't reach your library/);
    expect(bodies).toEqual([]);
  });
});

describe("70404 route: the ledger row and the preview's size", () => {
  const LIKED = Array.from({ length: 25 }, (_, i) => track(i));
  const RULE = { source: { kind: "liked" }, filters: [{ type: "duration", min_seconds: 360 }], limit: 100 };

  it("a preview charges one describe_playlist call at 2 rows per row its loaders returned (mutants R19, R20, R21)", async () => {
    await ledgerAdd("lane70404_open", 0); // the ledger table exists before the first read of it
    await ownerStore().storeSavedTracks(LIKED);
    const from = await ledger();
    model(RULE);
    const res = await post("liked songs over 6 minutes");
    expect(res.status).toBe(200);
    await flushAfter();
    expect(state.loaders).toHaveLength(1);
    const read = state.loaders[0].rowsRead();
    expect(read).toBeGreaterThan(0);
    const now = await ledger();
    expect({ calls: now.calls - from.calls, rows: now.rows - from.rows }).toEqual({ calls: 1, rows: describePlaylistRows(read) });
    expect(describePlaylistRows(read)).toBe(2 * read);
  });

  it("the preview shows the first 20 rows and hands Create every picked uri (mutants R22, R23)", async () => {
    await ownerStore().storeSavedTracks(LIKED);
    model(RULE);
    const res = await post("liked songs over 6 minutes");
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.count).toBeGreaterThanOrEqual(25);
    expect(out.rows).toHaveLength(20);
    expect(out.uris).toHaveLength(out.count);
    for (const t of LIKED) expect(out.uris).toContain(t.uri);
  });
});
