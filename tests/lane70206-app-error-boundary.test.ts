// Lane 70206 (from lane 70155's red test, findings 70155-9 and 70155-10), on the (app) error
// boundary src/app/(app)/error.tsx.
//
// 70155-9: in production Next hands the boundary a Server Component error whose message is React's
// redacted sentence (next/dist/compiled/react-server-dom-webpack client, error.md "Errors forwarded
// from Server Components show a generic message with an identifier") and a digest. The boundary
// printed error.message, so a store outage on a page showed that framework text over the digest.
// With a digest set it now shows the app's own fixed sentence and keeps the digest line.
// Controls: a client render error (no digest) still shows its own message, and "Not authenticated"
// (dev keeps the message, with a digest) still shows the session-expired copy without a reload.
//
// 70155-10: the boundary's beacon filed `page: location.pathname` raw, so each errored playlist
// opened its own per-page row on /usage and stored the playlist's id. It now files the page through
// metrics-client's normalizePage, as every other client_metrics row is. Control: a page with no id
// segment is filed unchanged.
//
// The component is called as a function with React's hooks stubbed (lane 70155's and 7943's style);
// its returned element tree is walked for the text a user sees. Stubbed: sessionStorage, location,
// navigator.sendBeacon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ beacons: [] as string[], reloads: 0, store: new Map<string, string>() }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      fn();
    },
    useState: (v: unknown) => [v, () => {}],
  };
});

const NEXT_PROD_MESSAGE =
  "An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.";
const FIXED = "Couldn't load this page right now. Try again in a moment.";

let pathname = "/playlists/37i9dQZF1DXcBWIGoYBM5M";

beforeEach(() => {
  state.beacons = [];
  state.reloads = 0;
  state.store.clear();
  pathname = "/playlists/37i9dQZF1DXcBWIGoYBM5M";
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => state.store.get(k) ?? null,
    setItem: (k: string, v: string) => void state.store.set(k, v),
  });
  vi.stubGlobal("location", {
    get pathname() {
      return pathname;
    },
  });
  vi.stubGlobal("window", { location: { reload: () => void state.reloads++ } });
  vi.stubGlobal("navigator", {
    sendBeacon: (_u: string, b: Blob) => {
      void b.text().then((t) => state.beacons.push(t));
      return true;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const { default: AppError } = await import("@/app/(app)/error");

function text(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  const props = (node as { props?: { children?: unknown } }).props;
  return props ? text(props.children) : "";
}

function serverError(message: string, digest = "3087346551") {
  return Object.assign(new Error(message), { digest });
}

/** The page shown after the one self-heal reload is spent (a failure that recurs within 10 min). */
function shownAfterReload(error: Error & { digest?: string }): string {
  state.store.set("app-error-reload-at", String(Date.now()));
  return text(AppError({ error }));
}

async function beaconPage(): Promise<string> {
  await new Promise((r) => setTimeout(r, 10));
  const body = JSON.parse(state.beacons[0]) as { events: { page: string }[] };
  return body.events[0].page;
}

describe("70155-9: a production server error shows the app's own sentence and its digest", () => {
  it("a store outage on a page (redacted message, digest set) shows the fixed sentence, no framework text", () => {
    const shown = shownAfterReload(serverError(NEXT_PROD_MESSAGE));
    console.log(`70155-9 shown: ${JSON.stringify(shown)}`);
    expect(shown).not.toContain("Server Components render");
    expect(shown).toContain(FIXED);
    expect(shown).toContain("3087346551");
  });

  it("control: a client render error (no digest) still shows its own message", () => {
    const shown = shownAfterReload(new TypeError("Cannot read properties of undefined (reading 'map')"));
    expect(shown).toContain("Cannot read properties of undefined (reading 'map')");
    expect(shown).not.toContain(FIXED);
  });

  it("control: 'Not authenticated' (dev keeps the message, digest set) shows the session-expired copy and does not reload", () => {
    const shown = text(AppError({ error: serverError("Not authenticated") }));
    expect(shown).toContain("Your Spotify session expired. Please sign in again.");
    expect(shown).not.toContain(FIXED);
    expect(state.reloads).toBe(0);
  });

  it("control: the first landing reloads once, the second within 10 min shows the page", () => {
    AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    expect(state.reloads).toBe(1);
    AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    expect(state.reloads).toBe(1);
  });
});

describe("70155-10: the beacon files the page under metrics-client's key", () => {
  it("a playlist page's error is filed under /playlists/[id]", async () => {
    AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    const page = await beaconPage();
    console.log(`70155-10 beacon page: ${page}`);
    expect(page).toBe("/playlists/[id]");
  });

  it("control: a page with no id segment is filed unchanged", async () => {
    pathname = "/home";
    AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    expect(await beaconPage()).toBe("/home");
  });
});
