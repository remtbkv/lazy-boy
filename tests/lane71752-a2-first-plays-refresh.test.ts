// Lane 71752, finding 71740 A2: a new friend's Home opens on an empty strip (the day is today in
// UTC, home/page.tsx's empty-store path). Before the fix its refresh sent `want = null` while the
// strip was empty, so the first 50 plays reached the cards and never the rows, and the only
// refreshes were at mount, 4 s later and every 2 minutes. Now an empty strip refreshes as
// "latest" (memory-rows.ts refreshWant), and each /api/sync reply re-reads the store while the
// strip is empty (sync-interval.ts onSyncReply, den-home.tsx).
// Lane 71758: converge/final already had refreshWant in memory-rows.ts (71204-3's all-time rule),
// so the A2 rule went there; this wrapper keeps the lane's cases with memory unable to answer.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshWant as memoryRefreshWant } from "@/app/(app)/home/memory-rows";
import { onSyncReply, SyncLoop } from "@/lib/budget/sync-interval";

const refreshWant = (o: { searching: boolean; selected: string; newestDay: string | null }) =>
  memoryRefreshWant(o.selected, o.newestDay, o.searching, false);

afterEach(() => {
  vi.useRealTimers();
});

describe("refreshWant", () => {
  it("an empty strip follows the latest day, so the first plays fill the rows", () => {
    expect(refreshWant({ searching: false, selected: "2026-12-19", newestDay: null })).toBe("latest");
  });

  it("keeps the rest of the rule: following the newest day, a pinned past day, the all-time list, a search", () => {
    expect(refreshWant({ searching: false, selected: "2026-12-19", newestDay: "2026-12-19" })).toBe("latest");
    expect(refreshWant({ searching: false, selected: "2026-12-17", newestDay: "2026-12-19" })).toBeNull();
    expect(refreshWant({ searching: false, selected: "all", newestDay: "2026-12-19" })).toBe("all");
    expect(refreshWant({ searching: false, selected: "all", newestDay: null })).toBe("all");
    expect(refreshWant({ searching: true, selected: "2026-12-19", newestDay: null })).toBeNull();
    expect(refreshWant({ searching: true, selected: "2026-12-19", newestDay: "2026-12-19" })).toBeNull();
  });
});

describe("onSyncReply", () => {
  it("hears each sync's reply, after it lands, a failed one included, until unsubscribed", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let fail = false;
    const loop = new SyncLoop(
      async () => {
        await new Promise((r) => setTimeout(r, 3_000)); // the load's step harvesting
        order.push("reply");
        if (fail) throw new Error("500");
        return { ok: true, intervalMs: 120_000 };
      },
      () => true,
    );
    const off = onSyncReply(() => order.push("heard"));
    const throwing = onSyncReply(() => {
      throw new Error("listener");
    });
    loop.start();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["reply", "heard"]);
    fail = true;
    await vi.advanceTimersByTimeAsync(123_000);
    expect(order).toEqual(["reply", "heard", "reply", "heard"]);
    off();
    throwing();
    fail = false;
    await vi.advanceTimersByTimeAsync(123_000);
    expect(order).toEqual(["reply", "heard", "reply", "heard", "reply"]);
    loop.stop();
  });
});

describe("den-home.tsx wiring", () => {
  // No DOM in this suite (vitest environment node); the two calls are pinned in the source.
  const src = readFileSync(path.join(__dirname, "../src/app/(app)/home/den-home.tsx"), "utf8");
  it("the refresh asks refreshWant with the strip's newest day, and a sync reply refreshes only while the strip is empty", () => {
    expect(src).toMatch(/const want = refreshWant\(selected, daily\[0\]\?\.day \?\? null, searching, memoryAllTime !== null\);/);
    expect(src).toMatch(/onSyncReply\(\(\) => \{\s*if \(stripEmpty\.current && document\.visibilityState === "visible"\) void doRefresh\.current\(true\);/);
    // Lane 72755: a day Home opened for a play the store has not listed leaves the strip empty in this sense.
    expect(src).toMatch(/stripEmpty\.current = daily\.every\(\(d\) => provisionalsRef\.current\.some\(\(p\) => p\.day === d\.day\)\);/);
  });
});
