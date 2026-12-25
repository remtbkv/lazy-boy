// Lane 70409 (hand mutants of src/app/(app)/error.tsx). Pins what tests/lane70206-app-error-boundary.test.ts
// leaves open, each written to fail on one surviving mutant:
//   70409-1  :17's header comment states the guard window the code (:46-51) replaced (failed at 45b4e1b, before 4ed4f1c).
//   70409-2  the self-heal window is 10 minutes, measured from the stamp, and the boundary millisecond
//            reloads (mutants 7, 8: `<=` and the old `10 * 1000`).
//   70409-3  the self-heal reload shows "Reloading…" (mutant 12: setRetrying(false)).
//   70409-4  "Try again" reloads and "Back to sign in" goes to /login (mutants 17, 18).
//   70409-5  the beacon posts one js-error to /api/metrics whose meta carries the digest and message
//            (mutants 19-22).
//   70409-6  the reload stamp is the device-level name sign-out keeps (mutant 4).
//
// Same harness as lane 70206's: the component is called as a function with useEffect run inline;
// useState hands back `state.initial` (when set) and records every setter call. Stubbed globals:
// sessionStorage, location, window.location.reload, navigator.sendBeacon. Date.now is pinned with
// vi.setSystemTime.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUserStorage } from "@/lib/user-storage";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  beacons: [] as { url: string; body: Promise<string> }[],
  reloads: 0,
  store: new Map<string, string>(),
  sets: [] as unknown[],
  initial: undefined as unknown,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      fn();
    },
    useState: (v: unknown) => [state.initial === undefined ? v : state.initial, (x: unknown) => void state.sets.push(x)],
  };
});

const NEXT_PROD_MESSAGE =
  "An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.";
const KEY = "app-error-reload-at";
const NOW = Date.UTC(2026, 11, 11, 13, 0, 0);
const MIN = 60 * 1000;

beforeEach(() => {
  state.beacons = [];
  state.reloads = 0;
  state.store.clear();
  state.sets = [];
  state.initial = undefined;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => state.store.get(k) ?? null,
    setItem: (k: string, v: string) => void state.store.set(k, v),
    removeItem: (k: string) => void state.store.delete(k),
    key: (i: number) => [...state.store.keys()][i] ?? null,
    get length() {
      return state.store.size;
    },
  });
  vi.stubGlobal("location", { pathname: "/home" });
  vi.stubGlobal("window", { location: { reload: () => void state.reloads++ } });
  vi.stubGlobal("navigator", {
    sendBeacon: (url: string, b: Blob) => {
      state.beacons.push({ url, body: b.text() });
      return true;
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const { default: AppError } = await import("@/app/(app)/error");

type El = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };

function text(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  const props = (node as El).props;
  return props ? text(props.children) : "";
}

function find(node: unknown, pred: (e: El) => boolean): El[] {
  if (node === null || node === undefined || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((n) => find(n, pred));
  const el = node as El;
  return [...(pred(el) ? [el] : []), ...find(el.props?.children, pred)];
}

function serverError(message: string, digest = "3087346551") {
  return Object.assign(new Error(message), { digest });
}

/** One landing with the stamp `ageMs` old (null: no stamp). Returns the reloads it caused. */
function landWithStampAge(ageMs: number | null): number {
  if (ageMs !== null) state.store.set(KEY, String(NOW - ageMs));
  const before = state.reloads;
  AppError({ error: serverError(NEXT_PROD_MESSAGE) });
  return state.reloads - before;
}

describe("70409-1: the header comment states the window the code uses", () => {
  it("error.tsx does not describe its guard as the 10-second window :46-50 replaced", () => {
    const src = readFileSync(path.join(process.cwd(), "src/app/(app)/error.tsx"), "utf8");
    expect(src).toMatch(/10 \* 60 \* 1000/);
    expect(src).not.toMatch(/\b10s timestamp guard\b/);
  });
});

describe("70409-2: one self-heal reload per 10 minutes, measured from the stamp", () => {
  it("a failure 5 minutes after the last reload shows the page instead of reloading (the T2.8 loop)", () => {
    expect(landWithStampAge(5 * MIN)).toBe(0);
    expect(state.store.get(KEY)).toBe(String(NOW - 5 * MIN));
  });

  it("a failure 9 min 59 s after the last reload still shows the page", () => {
    expect(landWithStampAge(10 * MIN - 1000)).toBe(0);
  });

  it("at exactly 10 minutes the window is over: one reload, and the stamp moves to now", () => {
    expect(landWithStampAge(10 * MIN)).toBe(1);
    expect(state.store.get(KEY)).toBe(String(NOW));
  });

  it("control: no stamp reloads once and writes now", () => {
    expect(landWithStampAge(null)).toBe(1);
    expect(state.store.get(KEY)).toBe(String(NOW));
  });
});

describe("70409-3: the self-heal reload shows 'Reloading…'", () => {
  it("the reload flips retrying to true, once", () => {
    landWithStampAge(null);
    expect(state.sets).toEqual([true]);
  });

  it("while retrying the page says Reloading… and not the error copy", () => {
    state.initial = true;
    state.store.set(KEY, String(NOW));
    const shown = text(AppError({ error: serverError(NEXT_PROD_MESSAGE) }));
    expect(shown).toBe(copy("ER6") + copy("ER7"));
  });

  it("control: a spent window flips nothing", () => {
    landWithStampAge(MIN);
    expect(state.sets).toEqual([]);
  });
});

describe("70409-4: the two ways out", () => {
  it("'Try again' reloads the page", () => {
    state.store.set(KEY, String(NOW));
    const tree = AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    const [button] = find(tree, (e) => e.type === "button");
    expect(text(button)).toBe(copy("ER4"));
    (button.props!.onClick as () => void)();
    expect(state.reloads).toBe(1);
  });

  it("'Back to sign in' links to /login", () => {
    const tree = AppError({ error: serverError(copy("ER16")) });
    const links = find(tree, (e) => typeof e.props?.href === "string");
    expect(links.map((l) => [text(l), l.props!.href])).toEqual([[copy("ER5"), "/login"]]);
  });
});

describe("70409-5: the beacon carries the digest and message as a js-error", () => {
  it("a server error posts one js-error to /api/metrics with meta 'rsc-error <digest> <message>' cut at 200", async () => {
    state.store.set(KEY, String(NOW));
    AppError({ error: serverError(NEXT_PROD_MESSAGE) });
    expect(state.beacons.map((b) => b.url)).toEqual(["/api/metrics"]);
    const body = JSON.parse(await state.beacons[0].body) as { events: Record<string, unknown>[] };
    expect(body.events).toEqual([
      { page: "/home", event: "js-error", value: 1, meta: `rsc-error 3087346551 ${NEXT_PROD_MESSAGE}`.slice(0, 200) },
    ]);
    expect((body.events[0].meta as string).length).toBe(200);
  });

  it("a client error (no digest) is filed as no-digest with its message", async () => {
    state.store.set(KEY, String(NOW));
    AppError({ error: new TypeError("Cannot read properties of undefined (reading 'map')") });
    const body = JSON.parse(await state.beacons[0].body) as { events: { meta: string }[] };
    expect(body.events[0].meta).toBe("rsc-error no-digest Cannot read properties of undefined (reading 'map')");
  });
});

describe("70409-6: the reload stamp is the device-level name sign-out keeps", () => {
  it("a sign-out clear between two failures does not buy a second reload", () => {
    expect(landWithStampAge(null)).toBe(1);
    const stores = [globalThis.sessionStorage as unknown as Parameters<typeof clearUserStorage>[0][number]];
    clearUserStorage(stores);
    expect(landWithStampAge(null)).toBe(0);
  });
});
