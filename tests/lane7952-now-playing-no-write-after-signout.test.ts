// Lane 7952, finding 7806-4 (lane 7806's client components audit, LIKELY there; confirmed here).
// The sign-out form clears this browser's user data in onSubmit, before the logout action runs
// (chrome.tsx: `clearThisBrowser(uid); void clearStored(idbKV(uid));`). The now-playing provider
// stays mounted and polling until the action's redirect lands, and its `broadcast` mirrored every
// applied poll and every optimistic action into localStorage under `lb-nowplaying@<uid>`. A poll
// answered with the song before the session cookie was gone, or a toggle in that window, put the
// signed-out user's song (title, artist, album, art URL) back on the device. The search payload
// copy has the guard (search-cache.ts `ended`, set by clearStored); this is its now-playing twin:
// once clearThisBrowser ran, nothing writes the cache again for the page load.
//
// The provider is called as a function with React's hooks stubbed (the repo has no DOM test
// environment), as in lane 7942's test. Its `refresh()` with no running loop is a direct poll.
// Real: now-playing-context.tsx's provider (pollOnce, toggle, broadcast), user-storage.ts
// (clearThisBrowser), now-playing-poll.ts, home-recovery.ts. Stubbed: localStorage and
// sessionStorage (in memory), document, the uid, the play/pause server action, and fetch
// (/api/now-playing answers when the test says so).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "u7952";
const KEY = `lb-nowplaying@${UID}`;

const state = vi.hoisted(() => ({ refs: [] as { current: unknown }[] }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: () => {},
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u7952" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));

const SONG = {
  track: { id: "t1", title: "Faint", artist: "Linkin Park", albumImage: "https://i.example/art", album: "Meteora" },
  isPlaying: true,
  progressMs: 23_000,
  durationMs: 162_106,
  context: null,
};

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    map: m,
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

// /api/now-playing: each call waits until the test releases it, then answers 200 with the song.
let release: (() => void)[] = [];
let local: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  release = [];
  local = memoryStorage();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", { visibilityState: "hidden" });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response(JSON.stringify({}), { status: 200 });
    await new Promise<void>((r) => release.push(r));
    return new Response(JSON.stringify({ playing: SONG, u: UID }), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

// A fresh provider module and user-storage per test: the guard is page-load state.
async function provider() {
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  const { clearThisBrowser } = await import("@/lib/user-storage");
  state.refs = [];
  const el = NowPlayingProvider({ children: null }) as unknown as {
    props: { value: { refresh: () => void; toggle: (p?: number) => Promise<{ ok: boolean }> } };
  };
  // The provider's second useRef is playingRef (aliveRef, playingRef, ...), as lane 7942 sets it.
  const playingRef = state.refs[1];
  return { value: el.props.value, clearThisBrowser, playingRef };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
async function answerPolls() {
  await settle(); // the fetch reaches its wait
  for (const r of release.splice(0)) r();
  await settle(); // the poll applies and broadcasts
}

describe("the now-playing cache after the sign-out clear (7806-4)", () => {
  it("control: a poll answered before sign-out writes lb-nowplaying@uid", async () => {
    const { value } = await provider();
    value.refresh();
    await answerPolls();
    expect(JSON.parse(local.getItem(KEY) ?? "null")?.playing?.track?.id).toBe("t1");
  });

  it("the sign-out form's clear removes it", async () => {
    const { value, clearThisBrowser } = await provider();
    value.refresh();
    await answerPolls();
    clearThisBrowser(UID);
    expect(local.getItem(KEY)).toBeNull();
  });

  it("a poll in flight at the sign-out submit lands after the clear and does not write it back", async () => {
    const { value, clearThisBrowser } = await provider();
    value.refresh(); // the poll goes out while still signed in
    await settle();
    clearThisBrowser(UID); // the form submits
    await answerPolls(); // the song arrives after the clear
    expect(local.getItem(KEY)).toBeNull();
  });

  it("a poll that starts after the clear (the redirect not yet landed) does not write it either", async () => {
    const { value, clearThisBrowser } = await provider();
    clearThisBrowser(UID);
    value.refresh();
    await answerPolls();
    expect(local.getItem(KEY)).toBeNull();
  });

  it("a play/pause toggle after the clear does not write the optimistic state back", async () => {
    const { value, clearThisBrowser, playingRef } = await provider();
    playingRef.current = SONG;
    clearThisBrowser(UID);
    const r = await value.toggle(30_000);
    expect(r.ok).toBe(true);
    expect(local.getItem(KEY)).toBeNull();
  });

  it("control: a toggle before sign-out writes it", async () => {
    const { value, playingRef } = await provider();
    playingRef.current = SONG;
    await value.toggle(30_000);
    expect(JSON.parse(local.getItem(KEY) ?? "null")?.playing?.isPlaying).toBe(false);
  });
});
