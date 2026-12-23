// Lane 71758 (continued by 71830), lane 71756 finding 4 (pending Rem; Rem's brief, Dec 19, 5:50 AM):
// a friend whose steps never succeed (approved but not yet in Spotify's User Management, so every
// call fails) kept last_ok_at null and read the muted "Lazy Boy starts with your last 50 plays..."
// with no time limit. The note now shows for the first 30 minutes after claimed_at; after that the
// store counts as stale from the join, so the friend reads the paused line, and Rem's notice its age.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CaptureHealthNotice } from "@/app/(app)/home/capture-health-notice";
import { captureHealth, captureHealthMessage, isNewStoreNote, NEW_STORE_LINE, FRIEND_PAUSED_LINE } from "@/lib/capture-health";

const NOW = Date.parse("2026-12-19T06:00:00Z");
const MIN = 60_000;
const live = { hasToken: true, status: "active", lastOkAt: null };
const html = (health: ReturnType<typeof captureHealth>) => renderToStaticMarkup(createElement(CaptureHealthNotice, { health, admin: false }));

describe("71756 F4: the new-store note lasts 30 minutes after claimed_at", () => {
  it("joined 10 min ago, no step yet: the muted new-store note", () => {
    const h = captureHealth(NOW, { ...live, claimedAt: NOW - 10 * MIN });
    expect(captureHealthMessage(h, false)).toBe(NEW_STORE_LINE);
    expect(isNewStoreNote(h, false)).toBe(true);
    expect(html(h)).toContain("text-muted-foreground");
  });

  it("joined 30 min ago exactly: still the note", () => {
    const h = captureHealth(NOW, { ...live, claimedAt: NOW - 30 * MIN });
    expect(captureHealthMessage(h, false)).toBe(NEW_STORE_LINE);
  });

  it("joined 31 min ago, no step yet: the paused line, amber, stale from the join", () => {
    const h = captureHealth(NOW, { ...live, claimedAt: NOW - 31 * MIN });
    console.log(`71756-4 31 min=${JSON.stringify(h)} line=${captureHealthMessage(h, false)}`);
    expect(captureHealthMessage(h, false)).toBe(FRIEND_PAUSED_LINE);
    expect(isNewStoreNote(h, false)).toBe(false);
    expect(html(h)).toContain("text-amber-400/90");
    expect(h).toEqual({ ok: false, staleForMs: 31 * MIN, reason: "stale" });
  });

  it("a step that succeeded counts as before, whatever claimed_at says", () => {
    const h = captureHealth(NOW, { ...live, lastOkAt: NOW - 5 * MIN, claimedAt: NOW - 90 * MIN });
    expect(h).toEqual({ ok: true, staleForMs: 5 * MIN, reason: null });
  });

  it("no claimed_at (Rem, who never claims an invite): unchanged", () => {
    const h = captureHealth(NOW, { ...live, claimedAt: null });
    expect(h).toEqual({ ok: false, staleForMs: null, reason: "stale" });
    expect(captureHealthMessage(h, true)).toBe("History capture stopped — check the Zenbook pinger.");
  });
});
