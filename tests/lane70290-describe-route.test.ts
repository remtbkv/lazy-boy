// Lane 70290, "Describe a playlist": POST /api/playlists/describe, run through the real gate
// (requireRouteUser over a mocked auth()), the real store (the throwaway SQLite file) and a
// captured global fetch standing in for the model. No test reaches Anthropic or Spotify.
//   invariant 1: the request carries only the static prompt and the user's text;
//   invariant 3: the preview never calls Spotify;
//   invariant 4: no key → 503, nothing called;
//   invariant 5: the daily cap, one retry on 429/5xx, the timeout, freeze;
//   invariant 6: the gate answers first; nothing of the answer is stored.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore, ownerUid } from "./owner-store";
import type { Track } from "@/lib/spotify";

const state = vi.hoisted(() => ({ signedIn: true, mode: "normal" as string }));

vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return { auth: async () => (state.signedIn ? { user: {}, uid: ownerUid(), admin: true } : null) };
});
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "0" }) }) }));
vi.mock("@/lib/budget/mode", () => ({ currentMode: async () => state.mode }));

const { POST } = await import("@/app/api/playlists/describe/route");
const { DESCRIBE_DAILY_CAP } = await import("@/lib/ai/rule");
const { systemPrompt } = await import("@/lib/ai/prompt");

type Call = { url: string; init: RequestInit };
let calls: Call[] = [];

const toolAnswer = (input: unknown) =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu_test", name: "playlist_rule", input }],
  });

function model(...answers: (Response | (() => Response) | "hang")[]) {
  calls = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a === "hang") {
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    return Promise.resolve(typeof a === "function" ? a() : a.clone());
  });
}

const post = (body: unknown) =>
  POST(
    new Request("http://127.0.0.1:3000/api/playlists/describe", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const LIKED_LONG = {
  source: { kind: "liked" },
  filters: [{ type: "duration", min_seconds: 360 }],
  limit: 100,
};

const raw = () => createClient({ url: process.env.TURSO_DATABASE_URL as string, intMode: "number" });
async function dump(): Promise<Record<string, unknown[]>> {
  const c = raw();
  const tables = await c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const out: Record<string, unknown[]> = {};
  for (const t of tables.rows) {
    const name = String(t.name);
    out[name] = (await c.execute(`SELECT * FROM "${name}"`)).rows.map((r) => ({ ...r }));
  }
  c.close();
  return out;
}

beforeEach(() => {
  state.signedIn = true;
  state.mode = "normal";
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // Each test starts with today's count at zero.
  const c = raw();
  await c.execute("DELETE FROM meta WHERE key = 'ai_describe_calls'").catch(() => {});
  c.close();
});

describe("70290 route: off unless configured, gated first", () => {
  it("no ANTHROPIC_API_KEY: 503 with a plain reason, no model call", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    model(toolAnswer(LIKED_LONG));
    const res = await post({ text: "liked songs over 6 minutes" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/no Anthropic API key/i);
    expect(calls).toEqual([]);
  });

  it("signed out: 401 from the gate, no model call, no count written", async () => {
    state.signedIn = false;
    model(toolAnswer(LIKED_LONG));
    const before = await dump();
    const res = await post({ text: "liked songs over 6 minutes" });
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
    expect(await dump()).toEqual(before);
  });

  it("freeze mode: 503, no model call", async () => {
    state.mode = "freeze";
    model(toolAnswer(LIKED_LONG));
    const res = await post({ text: "liked songs over 6 minutes" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/paused/i);
    expect(calls).toEqual([]);
  });

  it("refuses empty, over-long and malformed text with 400 before any model call", async () => {
    model(toolAnswer(LIKED_LONG));
    expect((await post({ text: "   " })).status).toBe(400);
    expect((await post({ text: "x".repeat(301) })).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect((await post({ text: 42 })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("70290 route: invariant 1, only the prompt and the user's words leave", () => {
  const SEEDED: Track[] = [
    { id: "s70290trk1", title: "Xyloquent Dawn", artist: "Brontide Mallow", uri: "spotify:track:s70290trk1", album: "Quillfeather Sessions", albumImage: null, durationMs: 400_000 },
    { id: "s70290trk2", title: "Murmuration Ledger", artist: "Pellucid Arch", uri: "spotify:track:s70290trk2", album: "Ferrous Bloom", albumImage: null, durationMs: 200_000 },
  ];
  const SEEDED_STRINGS = [
    "Vexillum Harbor", "s70290pl1", "Xyloquent", "Brontide", "Mallow", "Quillfeather", "Murmuration",
    "Pellucid", "Ferrous", "s70290trk1", "s70290trk2", "me70290", ownerUid(),
  ];
  const TEXT = "liked songs over 6 minutes I haven't played this year";

  it("the request body is the same before and after the store fills, and names nothing in it", async () => {
    model(toolAnswer(LIKED_LONG));
    expect((await post({ text: TEXT })).status).toBe(200);
    const empty = String(calls[0].init.body);

    const s = ownerStore();
    await s.storePlaylists([{ id: "s70290pl1", name: "Vexillum Harbor", ownerId: "me70290", image: null, trackCount: 2 }], "me70290");
    await s.storePlaylistTracks("s70290pl1", SEEDED);
    await s.storeSavedTracks(SEEDED);
    await s.recordPlays(
      SEEDED.map((t, i) => ({
        trackId: t.id, name: t.title, artist: t.artist, uri: t.uri, album: t.album ?? null, albumImage: null,
        durationMs: t.durationMs ?? null, playedAt: `2026-12-0${i + 1}T12:00:00.000Z`,
        contextType: "playlist", contextUri: "spotify:playlist:s70290pl1",
      })),
    );

    model(toolAnswer(LIKED_LONG));
    const res = await post({ text: TEXT });
    expect(res.status).toBe(200);
    const body = String(calls[0].init.body);
    expect(body).toBe(empty);
    for (const s of SEEDED_STRINGS) expect(body, s).not.toContain(s);

    const parsed = JSON.parse(body);
    expect(Object.keys(parsed).sort()).toEqual(["max_tokens", "messages", "model", "system", "tool_choice", "tools"]);
    expect(parsed.messages).toEqual([{ role: "user", content: TEXT }]);
    expect(parsed.max_tokens).toBeLessThanOrEqual(1024);
    expect(parsed.tool_choice).toEqual({ type: "tool", name: "playlist_rule" });
    // The one store row the preview found reached the user, not the model.
    const out = await res.json();
    expect(out.rows.map((r: { title: string }) => r.title)).toEqual(["Xyloquent Dawn"]);
  });

  it("the only network call is to Anthropic (invariant 3: nothing touches Spotify before Create)", async () => {
    model(toolAnswer(LIKED_LONG));
    await post({ text: TEXT });
    expect(calls.map((c) => new URL(c.url).origin)).toEqual(["https://api.anthropic.com"]);
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("x-api-key")).toBe("test-key-not-real");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
  });
});

// Review 70291 (finding 70291-1, lane 70304): the case above never types a stored name, so a leak
// keyed on the typed words (resolve the user's half-typed playlist before asking the model) would
// pass it. Here the text types the first word of every kind of seeded name and nothing more.
describe("70290 route: invariant 1 when the text types part of stored names", () => {
  const PLAYLIST = { id: "k70304pl1", name: "Quorvane Tidewell" };
  const CONTEXT = { id: "k70304ctx1", name: "Marrowind Halyard" };
  const TRACK: Track = {
    id: "k70304trk1", title: "Zephyrine Lattice", artist: "Corvaldo Brightfen", uri: "spotify:track:k70304trk1",
    album: "Ostrava Glimmerhouse", albumImage: null, durationMs: 400_000,
  };
  // One typed fragment per kind: playlist, title, artist, album, play context.
  const TEXT = "liked songs over 6 minutes not in quorvane, like zephyrine by corvaldo off ostrava, played from marrowind";
  // Every seeded string the user did not type.
  const UNTYPED = [
    "Tidewell", "Halyard", "Lattice", "Brightfen", "Glimmerhouse", "Quorvane", "Marrowind", "Zephyrine",
    "Corvaldo", "Ostrava", "k70304pl1", "k70304ctx1", "k70304trk1", "me70304", ownerUid(),
  ];
  const NOW = new Date("2026-12-10T12:00:00.000Z");

  async function seed() {
    const s = ownerStore();
    await s.storePlaylists(
      [PLAYLIST, CONTEXT].map((p) => ({ ...p, ownerId: "me70304", image: null, trackCount: 1 })),
      "me70304",
    );
    await s.storePlaylistTracks(PLAYLIST.id, [TRACK]);
    await s.storePlaylistTracks(CONTEXT.id, [TRACK]);
    await s.storeSavedTracks([TRACK]);
    await s.recordPlays([{
      trackId: TRACK.id, name: TRACK.title, artist: TRACK.artist, uri: TRACK.uri, album: TRACK.album ?? null,
      albumImage: null, durationMs: TRACK.durationMs ?? null, playedAt: "2026-12-09T12:00:00.000Z",
      contextType: "playlist", contextUri: `spotify:playlist:${CONTEXT.id}`,
    }]);
  }

  it("every call, the retry included, carries exactly the typed text and the static prompt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await seed();
    model(new Response("overloaded", { status: 529 }), toolAnswer(LIKED_LONG));
    expect((await post({ text: TEXT })).status).toBe(200);
    expect(calls).toHaveLength(2);
    for (const [i, c] of calls.entries()) {
      const body = String(c.init.body);
      const parsed = JSON.parse(body);
      expect(parsed.messages, `call ${i}`).toEqual([{ role: "user", content: TEXT }]);
      expect(parsed.system, `call ${i}`).toBe(systemPrompt("2026-12-10"));
      // Case-sensitive on purpose: the user typed these lowercase, the store holds them capitalized.
      for (const s of UNTYPED) expect(body, `call ${i}: ${s}`).not.toContain(s);
      const headers = JSON.stringify([...new Headers(c.init.headers).entries()]);
      for (const s of UNTYPED) expect(headers, `call ${i} headers: ${s}`).not.toContain(s);
    }
  });

  it("control: the same request still answers the preview from the store", async () => {
    await seed();
    model(toolAnswer(LIKED_LONG));
    const res = await post({ text: TEXT });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.rows.map((r: { title: string }) => r.title)).toContain("Zephyrine Lattice");
  });
});

describe("70290 route: bounded spend", () => {
  it("the cap: call 21 in a UTC day answers 429 without calling the model", async () => {
    model(toolAnswer({ unsupported: { asked_for: "energy" } }));
    for (let i = 0; i < DESCRIBE_DAILY_CAP; i++) {
      expect((await post({ text: "high energy songs" })).status).toBe(200);
    }
    expect(calls).toHaveLength(DESCRIBE_DAILY_CAP);
    const res = await post({ text: "high energy songs" });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/20/);
    expect(calls).toHaveLength(DESCRIBE_DAILY_CAP);
  });

  it("a stored count from another day does not count against today", async () => {
    const c = raw();
    await c.execute({ sql: "INSERT INTO meta (key, value) VALUES ('ai_describe_calls', ?)", args: [JSON.stringify({ day: "2000-01-01", n: 999 })] });
    c.close();
    model(toolAnswer({ unsupported: { asked_for: "energy" } }));
    expect((await post({ text: "high energy songs" })).status).toBe(200);
  });

  it("retries once on a 5xx, then succeeds", async () => {
    model(new Response("overloaded", { status: 529 }), toolAnswer(LIKED_LONG));
    expect((await post({ text: "liked songs over 6 minutes" })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("retries once on a 429, then gives up with a plain 502", async () => {
    model(new Response("slow down", { status: 429, headers: { "retry-after": "1" } }));
    const res = await post({ text: "liked songs over 6 minutes" });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/try again/i);
    expect(calls).toHaveLength(2);
  });

  it("does not retry a 400", async () => {
    model(new Response("bad", { status: 400 }));
    expect((await post({ text: "liked songs over 6 minutes" })).status).toBe(502);
    expect(calls).toHaveLength(1);
  });

  it("times out a call that never answers, without a retry", async () => {
    vi.useFakeTimers();
    model("hang");
    const pending = post({ text: "liked songs over 6 minutes" });
    // The store reads before the call are real I/O: wait for the call, then run its clock out.
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(16_000);
    const res = await pending;
    expect(res.status).toBe(504);
    expect(calls).toHaveLength(1);
  });

  it("the model's answer and the user's text are never stored", async () => {
    const before = await dump();
    model(toolAnswer({ source: { kind: "liked" }, filters: [{ type: "text", field: "title", match: "contains", value: "qqmarker70290" }], limit: 10 }));
    const res = await post({ text: "liked songs called qqmarker70290" });
    expect(res.status).toBe(200);
    const after = await dump();
    expect(JSON.stringify(after)).not.toContain("qqmarker70290");
    // Outside meta and the read ledger, no table changed; in meta only the day's count and the
    // history payload's own version stamp may move.
    for (const t of Object.keys(after).filter((t) => t !== "meta" && t !== "usage_ledger")) {
      expect(after[t], t).toEqual(before[t]);
    }
    const keys = (d: Record<string, unknown[]>) =>
      new Map(d.meta.map((r) => [String((r as { key: string }).key), String((r as { value: string }).value)]));
    const changed = [...keys(after)].filter(([k, v]) => keys(before).get(k) !== v).map(([k]) => k);
    expect(changed.filter((k) => !["ai_describe_calls", "slow_seq_pub"].includes(k))).toEqual([]);
  });
});
