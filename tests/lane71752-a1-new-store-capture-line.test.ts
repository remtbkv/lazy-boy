// Lane 71752, finding 71740 A1 (copy pending Rem, 71740 For Rem 1): a friend has no sync_state
// row until their first claim, so the first Home paint read last_ok_at as null and said "History
// capture stopped — check the Zenbook pinger." Now a friend's new store gets 71740's recommended
// line, muted, and a friend whose capture is stale is told to tell Rem; Rem's lines are unchanged.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CaptureHealthNotice } from "@/app/(app)/home/capture-health-notice";
import { captureHealth, captureHealthMessage } from "@/lib/capture-health";

const NOW = Date.parse("2026-12-19T06:00:00Z");
const MIN = 60_000;
const live = { hasToken: true, status: "active" };
const newStore = captureHealth(NOW, { ...live, lastOkAt: null });
const stale = captureHealth(NOW, { ...live, lastOkAt: NOW - 42 * MIN });
const signedOut = captureHealth(NOW, { hasToken: false, status: "active", lastOkAt: null });

describe("a friend's capture line", () => {
  it("a new store (no step has succeeded) says where history starts, not that capture stopped", () => {
    expect(captureHealthMessage(newStore, false)).toBe("Lazy Boy starts with your last 50 plays and records from here.");
  });
  it("a stale capture says paused and to tell Rem, never the Zenbook pinger", () => {
    expect(captureHealthMessage(stale, false)).toBe("History capture paused. Tell Rem if this stays.");
  });
  it("signed out still says to sign in again", () => {
    expect(captureHealthMessage(signedOut, false)).toBe("History capture stopped — Spotify is signed out. Sign in again.");
  });
});

describe("Rem's capture line is unchanged", () => {
  it("names the pinger, with the age when there is one", () => {
    expect(captureHealthMessage(newStore, true)).toBe("History capture stopped — check the Zenbook pinger.");
    expect(captureHealthMessage(stale, true)).toBe("History capture stopped 42 min ago — check the Zenbook pinger.");
  });
});

describe("Home's notice", () => {
  const html = (health: Parameters<typeof CaptureHealthNotice>[0]["health"], admin: boolean) =>
    renderToStaticMarkup(createElement(CaptureHealthNotice, { health, admin }));
  it("renders a friend's new-store line muted and the warnings amber", () => {
    expect(html(newStore, false)).toContain("text-muted-foreground");
    expect(html(newStore, false)).toContain("Lazy Boy starts with your last 50 plays");
    expect(html(newStore, false)).not.toContain("Zenbook");
    expect(html(stale, false)).toContain("text-amber-400/90");
    expect(html(newStore, true)).toContain("text-amber-400/90");
    expect(html(newStore, true)).toContain("Zenbook pinger");
  });
  it("the page passes the gate's admin flag", () => {
    const src = readFileSync(path.join(__dirname, "../src/app/(app)/home/page.tsx"), "utf8");
    // HomeNotices renders the notice since lane 71792 (71787-3) and passes it admin.
    expect(src).toMatch(/<HomeNotices[^>]*admin=\{user\.admin\}[^>]*\/>/);
  });
});
