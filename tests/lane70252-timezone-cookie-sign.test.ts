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
/** A browser cookie jar in small: reads give `initial`, each write is recorded (lane 71710). */
function jar(initial: string) {
  const writes: string[] = [];
  return {
    writes,
    // TimezoneCookie republishes on the tab's return (lane 71792, 71787-9).
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
    get cookie() {
      return initial;
    },
    set cookie(v: string) {
      writes.push(v);
    },
  };
}

describe("70252: the tzoffset cookie's sign at its writer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    refresh.calls = 0;
  });

  it("New York in winter (UTC-5) publishes -300 and refreshes once", () => {
    const doc = jar("");
    vi.stubGlobal("document", doc);
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);
    TimezoneCookie();
    expect(doc.writes[0]).toMatch(/^tzoffset=-300;/);
    expect(refresh.calls).toBe(1);
  });

  // Production also publishes the zone and skips only when both cookies match (lane 71710).
  it("control: a UTC browser whose cookies already say 0 and UTC is left alone with no refresh", () => {
    const doc = jar("a=1; tzoffset=0; tzname=UTC");
    vi.stubGlobal("document", doc);
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(0);
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "UTC" } as Intl.ResolvedDateTimeFormatOptions);
    TimezoneCookie();
    expect(doc.writes).toEqual([]);
    expect(refresh.calls).toBe(0);
  });
});
