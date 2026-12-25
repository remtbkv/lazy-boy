// Lane 70250, finding 70210-5 (ported from lane 70210's lane70210-home-notices.test.ts): no test
// rendered Home's two notices, so either guard could flip and the notice show on every load or
// never, and the retry time could be wrong. Renders the real components to markup. The retry time
// renders in the runtime's zone and default locale (rate-limit-notice.tsx's comment; 7806-5 is
// Rem's call), so TZ is pinned to UTC here and the hour format may be 12- or 24-hour: this pins
// HEAD's behavior, it does not endorse it. Since lane 71548 (7806-5, decided by lane 71590: tzoffset
// shift) the server shifts by the page's `tz` (the browser's offset); tz 0 here keeps the UTC render.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { captureHealth } from "@/lib/capture-health";
import { CaptureHealthNotice } from "@/app/(app)/home/capture-health-notice";
import { RateLimitNotice } from "@/app/(app)/home/rate-limit-notice";
import { copy, html as escaped, likeHtml, re } from "./copy-text";

vi.hoisted(() => {
  process.env.TZ = "UTC";
});

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/<!-- -->/g, "");
const NOW = Date.UTC(2026, 11, 10, 13, 0);
// A future instant: the page passes `until` only while the cooldown is active (home/page.tsx).
const UNTIL = Date.UTC(2099, 0, 1, 13, 5);

describe("CaptureHealthNotice", () => {
  it("says nothing while capture is healthy", () => {
    // production's inputs: the app database's last_ok_at, a token row, the users status (lane 71710)
    const ok = captureHealth(NOW, { lastOkAt: NOW - 60_000, hasToken: true, status: "active" });
    expect(ok.ok).toBe(true);
    expect(html(createElement(CaptureHealthNotice, { health: ok, admin: true }))).toBe("");
  });

  it("says nothing for the null the page passes during a cooldown or a failed health read", () => {
    expect(html(createElement(CaptureHealthNotice, { health: null, admin: true }))).toBe("");
  });

  it("shows a stopped capture with its age", () => {
    const stale = captureHealth(NOW, { lastOkAt: NOW - 5 * 3_600_000, hasToken: true, status: "active" });
    expect(stale.ok).toBe(false);
    const out = html(createElement(CaptureHealthNotice, { health: stale, admin: true }));
    expect(out).toContain(escaped(copy("HM43", { age: copy("HM34", { n: 5 }) })));
    expect(out).toContain("text-amber-400/90");
  });
});

describe("RateLimitNotice", () => {
  it("control: an active cooldown shows the rate-limit line", () => {
    expect(html(createElement(RateLimitNotice, { until: UNTIL, tz: 0 }))).toMatch(likeHtml("HM37"));
  });

  it("is absent when the page passes 0 (no cooldown)", () => {
    expect(html(createElement(RateLimitNotice, { until: 0, tz: 0 }))).toBe("");
  });

  it("shows the retry time to the minute, in the rendering zone (UTC here)", () => {
    expect(html(createElement(RateLimitNotice, { until: UNTIL, tz: 0 }))).toMatch(new RegExp(re(escaped(copy("HM37", { time: "TIME" }))).replace("TIME", "(1:05\\s?PM|13:05)")));
  });
});
