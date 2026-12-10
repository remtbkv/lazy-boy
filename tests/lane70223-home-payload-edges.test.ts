// Lane 70223: the Home payload's opening day and its current check, which no test held (findings
// 70156-8 and 70156-9; ported from lane 70156's lane70156-home-payload-edges.test.ts, hand mutants
// H02, H03, H05, C01, C04).
//
// 70156-8, rebuildHomePayload:
// H02: an empty strip falls back to the local today (`Date.now() + tzOffsetMinutes * 60_000`) for
//   initialDay. Every payload test had a play in the window, so the sign of the offset was untested.
//   Known answer: 9 PM Dec 9 in New York (-300) is Dec 9, not Dec 10.
// H03/H05: the payload opens on the newest strip day (`daily[0]`) and reads that day's rows with the
//   payload's offset; every payload test had one day, or plays that fall on one day in UTC and NY.
//
// 70156-9, homePayloadCurrent:
// C01: a payload of another shape is not current, so the sync rebuilds after a deploy that moves it.
// C04: a payload built over an empty store (maxPlayId null) is current. Without the
//   `row.newest === null` arm every sync tick of a store with no plays rebuilds.
//
// Real store (tests/setup.ts), no Spotify, Date pinned, as tests/lane70129-*.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

describe("70156-8/70156-9: Home payload opening day and current check", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await resetStore();
  });
  afterEach(() => vi.useRealTimers());

  it("H02: an empty strip opens on the user's local today, not UTC's or tomorrow's", async () => {
    // 02:00 UTC Dec 10 = 9 PM Dec 9 in New York (EST).
    vi.setSystemTime(new Date("2026-12-10T02:00:00.000Z"));
    await store.setUserTzOffset(-300);
    const p = await store.rebuildHomePayload();
    expect(p.daily).toEqual([]);
    expect(p.tzOffsetMinutes).toBe(-300);
    expect(p.initialDay).toBe("2026-12-09");
  });

  it("H02 control: at noon in New York every reading gives the same day", async () => {
    vi.setSystemTime(new Date("2026-12-09T17:00:00.000Z"));
    await store.setUserTzOffset(-300);
    expect((await store.rebuildHomePayload()).initialDay).toBe("2026-12-09");
  });

  it("H03/H05: Home opens on the newest strip day, with that day's rows bucketed in the user's zone", async () => {
    // Noon Dec 9 in New York. b ended 10 AM Dec 9 there; a ended 10 PM Dec 8 there, which is
    // 03:00 UTC Dec 9, so a UTC bucket would put a on Dec 9 too.
    vi.setSystemTime(new Date("2026-12-09T17:00:00.000Z"));
    await store.setUserTzOffset(-300);
    await store.recordPlays([
      play("a", "2026-12-09T03:00:00.000Z", 180_000),
      play("b", "2026-12-09T15:00:00.000Z", 180_000),
    ]);
    const p = await store.rebuildHomePayload();
    expect(p.daily.map((d) => d.day)).toEqual(["2026-12-09", "2026-12-08"]);
    expect(p.initialDay).toBe("2026-12-09");
    expect(p.initialTracks.map((r) => r.id)).toEqual(["b"]);
  });

  it("C04: a payload built over an empty store is current", async () => {
    vi.setSystemTime(new Date("2026-12-09T17:00:00.000Z"));
    await store.setUserTzOffset(-300);
    const p = await store.rebuildHomePayload();
    expect(p.maxPlayId).toBeNull();
    expect(await store.homePayloadCurrent()).toBe(true);
  });

  it("C04 control: a play landing after the empty build makes it stale", async () => {
    vi.setSystemTime(new Date("2026-12-09T17:00:00.000Z"));
    await store.setUserTzOffset(-300);
    await store.rebuildHomePayload();
    await store.recordPlays([play("a", "2026-12-09T16:00:00.000Z", 180_000)]);
    expect(await store.homePayloadCurrent()).toBe(false);
  });

  it("C01: a stored payload of another shape (an older deploy's) is not current", async () => {
    vi.setSystemTime(new Date("2026-12-09T17:00:00.000Z"));
    await store.setUserTzOffset(-300);
    await store.recordPlays([play("a", "2026-12-09T15:00:00.000Z", 180_000)]);
    await store.rebuildHomePayload();
    // Control: the payload as built is current.
    expect(await store.homePayloadCurrent()).toBe(true);
    const c = await rawClient();
    await c.execute("UPDATE meta SET value = json_set(value, '$.shape', 'v1') WHERE key = 'home_payload'");
    expect(await store.getHomePayload()).toBeNull();
    expect(await store.homePayloadCurrent()).toBe(false);
  });
});
