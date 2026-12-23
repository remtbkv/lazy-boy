// Lane 71792, finding 71787-9: the timezone cookies were written once per page load. TimezoneCookie
// lives in the (app) layout, which never remounts, so a Home tab left open across a daylight-saving
// change (or carried to another zone) kept sending the old tzoffset and tzname to the server's day
// buckets and to /api/sync until a full reload. The check now runs again each time the tab comes
// back into view.
//
// The REAL TimezoneCookie runs under react-dom against a stub document (it renders no element);
// next/navigation's router is a spy. The zone and the offset are the browser's, stubbed per case.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { TimezoneCookie } = await import("@/components/timezone-cookie");

let jar: Map<string, string>;
let doc: EventTarget & { visibilityState: string; cookie: string };
let root: Root;
let offsetMin = 300; // getTimezoneOffset(): minutes BEHIND UTC (America/New_York in winter)
let zone = "America/New_York";

const cookie = (k: string) => jar.get(k);
const show = (visible: boolean) =>
  act(() => {
    doc.visibilityState = visible ? "visible" : "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  });

beforeEach(async () => {
  jar = new Map();
  router.refresh.mockClear();
  offsetMin = 300;
  zone = "America/New_York";
  vi.spyOn(Date.prototype, "getTimezoneOffset").mockImplementation(() => offsetMin);
  const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), timeZone: zone };
  });
  const events = new EventTarget();
  // defineProperties, not Object.assign: assign would copy the cookie getter's value, not the accessor.
  doc = Object.defineProperties(events, {
    visibilityState: { value: "visible", writable: true },
    activeElement: { value: null },
    body: { value: null },
    cookie: {
      get: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      set: (s: string) => {
        const pair = s.split(";")[0];
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      },
    },
  }) as typeof doc;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {}, addEventListener: () => {}, removeEventListener: () => {} });
  const container = { nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", addEventListener: () => {}, removeEventListener: () => {} } as unknown as Element;
  root = createRoot(container);
  await act(async () => root.render(createElement(TimezoneCookie)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("71787-9: TimezoneCookie re-checks the zone when the tab comes back", () => {
  it("the mount writes both cookies and refreshes once", () => {
    expect(cookie("tzoffset")).toBe("-300");
    expect(cookie("tzname")).toBe("America/New_York");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("a daylight-saving change while the tab was away is published on its return, with one refresh", async () => {
    await show(false);
    offsetMin = 240; // the clocks went forward
    await show(true);
    expect(cookie("tzoffset")).toBe("-240");
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it("a move to another zone is published on the return", async () => {
    await show(false);
    offsetMin = 360;
    zone = "America/Chicago";
    await show(true);
    expect(cookie("tzoffset")).toBe("-360");
    expect(cookie("tzname")).toBe("America/Chicago");
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it("a return with nothing changed writes nothing and does not refresh", async () => {
    await show(false);
    await show(true);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("going hidden does not check", async () => {
    offsetMin = 240;
    await show(false);
    expect(cookie("tzoffset")).toBe("-300");
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });
});
