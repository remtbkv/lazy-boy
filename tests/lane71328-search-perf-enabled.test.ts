// Lane 71386, finding 71328-1: searchPerfEnabled (src/lib/search-perf.ts:19-31) had no test; every
// harness that reaches it mocks it to false. Pins :20 (the memo), :21 (no window), :24-25 (?perf=1
// stores the flag, ?perf=0 removes it), :26 (the flag reads "1") and :30 (the answer returned).
// `enabled` is module state, so each case loads a fresh module after stubbing window with
// location.search and a fake localStorage. No browser, no test DOM.
import { afterEach, describe, expect, it, vi } from "vitest";

const FLAG = "lb-perf";

function fakeStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    m,
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

async function fresh(search: string | null, store?: ReturnType<typeof fakeStorage>) {
  vi.resetModules();
  if (search === null) vi.stubGlobal("window", undefined);
  else vi.stubGlobal("window", { location: { search }, localStorage: store });
  return (await import("@/lib/search-perf")).searchPerfEnabled;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71328-1: searchPerfEnabled reads ?perf and the lb-perf flag once per page (search-perf.ts:19-31)", () => {
  it("?perf=1 gives true and stores lb-perf \"1\"", async () => {
    const store = fakeStorage();
    const enabled = await fresh("?perf=1", store);
    expect(enabled()).toBe(true);
    expect(store.m.get(FLAG)).toBe("1");
  });

  it("no query and an empty store gives false", async () => {
    const store = fakeStorage();
    const enabled = await fresh("", store);
    expect(enabled()).toBe(false);
    expect(store.m.has(FLAG)).toBe(false);
  });

  it("no query and a stored \"1\" gives true (the flag sticks across visits)", async () => {
    const enabled = await fresh("", fakeStorage({ [FLAG]: "1" }));
    expect(enabled()).toBe(true);
  });

  it("?perf=0 with a stored \"1\" gives false and removes the key", async () => {
    const store = fakeStorage({ [FLAG]: "1" });
    const enabled = await fresh("?perf=0", store);
    expect(enabled()).toBe(false);
    expect(store.m.has(FLAG)).toBe(false);
  });

  it("a second call returns the memoized answer after the store changes", async () => {
    const store = fakeStorage();
    const enabled = await fresh("?perf=1", store);
    expect(enabled()).toBe(true);
    store.m.delete(FLAG);
    expect(enabled()).toBe(true);
    const off = await fresh("", fakeStorage());
    expect(off()).toBe(false);
    vi.stubGlobal("window", { location: { search: "" }, localStorage: fakeStorage({ [FLAG]: "1" }) });
    expect(off()).toBe(false);
  });

  it("no window gives false", async () => {
    const enabled = await fresh(null);
    expect(enabled()).toBe(false);
  });
});
