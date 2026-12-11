// Lane 70252 (review of lane 70251, finding 70210-6). Lane 70251 pins tz.ts's reading of the tzoffset
// cookie (New York's cookie -300 is -300). The cookie's sign is set by its writer,
// src/components/timezone-cookie.tsx (`-new Date().getTimezoneOffset()`), which no test imports, so the
// writer could publish +300 for New York and every reader test would still pass. Calls the component
// with useEffect run at once and a stub document; New York in winter (getTimezoneOffset() = 300) must
// publish tzoffset=-300. Green at main; red on review mutant W1 (the flip dropped).
import { afterEach, describe, expect, it, vi } from "vitest";

const refresh = vi.hoisted(() => ({ calls: 0 }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return { ...real, useEffect: (fn: () => void) => void fn() };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => void refresh.calls++ }) }));

const { TimezoneCookie } = await import("@/components/timezone-cookie");

describe("70252: the tzoffset cookie's sign at its writer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    refresh.calls = 0;
  });

  it("New York in winter (UTC-5) publishes -300 and refreshes once", () => {
    const doc = { cookie: "" };
    vi.stubGlobal("document", doc);
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);
    TimezoneCookie();
    expect(doc.cookie).toMatch(/^tzoffset=-300;/);
    expect(refresh.calls).toBe(1);
  });

  it("control: a UTC browser whose cookie already says 0 is left alone with no refresh", () => {
    const doc = { cookie: "a=1; tzoffset=0" };
    vi.stubGlobal("document", doc);
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(0);
    TimezoneCookie();
    expect(doc.cookie).toBe("a=1; tzoffset=0");
    expect(refresh.calls).toBe(0);
  });
});
