// Lane 72731 (second review of lane 72722's playback work). After a replayed empty answer (the
// route's memo, `memoLeftMs`), lane 72729's provider waited for the memo to lapse, up to
// 5000 + 100 ms, but screenAnswer dated the run's staleness from the replay's hold with
// EMPTY_STALE_MS = 5000: the confirming re-ask came past it, started a new run and cost another
// 600 ms hold and request. screenAnswer now takes the time left on the memo, sets the wait itself
// and dates the staleness from when that re-ask is due, so the hold survives the wait.
import { describe, expect, it } from "vitest";
import { EMPTY_CONFIRM_MS, EMPTY_STALE_MS, NO_SCREEN_MEMORY, screenAnswer } from "@/lib/now-playing-poll";
import { NOW_PLAYING_MEMO_MS } from "@/lib/now-playing-memo";

const T0 = Date.UTC(2026, 11, 24, 7, 0);
const song = { track: { id: "A" }, isPlaying: true, progressMs: 60_000, durationMs: 200_000 };
const RTT = 300; // the re-ask's round trip

describe("72731: a replayed empty answer's hold survives the wait for the memo", () => {
  it("a replay with the whole memo left: the re-ask waits it out and still confirms", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    expect(first.action).toBe("hold");
    const replay = screenAnswer(song, null, T0 + 600, first.mem, NOW_PLAYING_MEMO_MS);
    expect(replay).toMatchObject({ action: "hold", retryInMs: NOW_PLAYING_MEMO_MS + 100 });
    const due = T0 + 600 + NOW_PLAYING_MEMO_MS + 100;
    expect(screenAnswer(song, null, due + RTT, replay.mem).action).toBe("apply");
  });

  it("the boundary: EMPTY_STALE_MS after the re-ask was due confirms, 1 ms later is a new first", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    const replay = screenAnswer(song, null, T0 + 600, first.mem, NOW_PLAYING_MEMO_MS);
    const due = T0 + 600 + (replay.action === "hold" ? replay.retryInMs : NaN);
    expect(screenAnswer(song, null, due + EMPTY_STALE_MS, replay.mem).action).toBe("apply");
    expect(screenAnswer(song, null, due + EMPTY_STALE_MS + 1, replay.mem).action).toBe("hold");
  });

  it("a replay that starts the run waits for the memo too, and its re-ask confirms", () => {
    const replay = screenAnswer(song, null, T0, NO_SCREEN_MEMORY, NOW_PLAYING_MEMO_MS);
    expect(replay).toMatchObject({ action: "hold", retryInMs: NOW_PLAYING_MEMO_MS + 100 });
    expect(screenAnswer(song, null, T0 + NOW_PLAYING_MEMO_MS + 100 + RTT, replay.mem).action).toBe("apply");
  });

  it("a memo with less left than the confirm gap: the replay's re-ask waits the gap", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    expect(screenAnswer(song, null, T0 + 600, first.mem, 200)).toMatchObject({ action: "hold", retryInMs: EMPTY_CONFIRM_MS + 100 });
  });
});
