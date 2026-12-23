// Lane 71758 (continued by 71830), lane 71751 finding B1 (Rem, 5:55 AM): allowUserCall pruned every
// window older than the CALLER's windowMs whenever a call opened a new window. Save Queue's is five
// minutes and every other limit's 60 s, so any user's player call, fresh now-playing poll, search
// or /api/sync load 61 s after two saves deleted the saver's window, and a third save ran. Each
// window is now pruned by its own length. The review's probe, as a known answer.
import { beforeEach, describe, expect, it } from "vitest";
import { mintUid } from "@/lib/identity";
import { allowUserCall, clearUserBuckets, PLAYER_LIMIT, SAVE_QUEUE_LIMIT } from "@/lib/user-bucket";

const A = mintUid("aaaaaaaaaaaa");
const B = mintUid("bbbbbbbbbbbb");
const T0 = 1_800_000_000_000;
const save = (uid: typeof A, at: number) => allowUserCall("save-queue", uid, at, SAVE_QUEUE_LIMIT.limit, SAVE_QUEUE_LIMIT.windowMs);
const player = (uid: typeof A, at: number) => allowUserCall("player", uid, at, PLAYER_LIMIT.limit, PLAYER_LIMIT.windowMs);

describe("71751 B1: each per-user window is pruned by its own length", () => {
  beforeEach(() => clearUserBuckets());

  it("alone: a third save inside five minutes is refused", () => {
    expect([save(A, T0), save(A, T0 + 1_000), save(A, T0 + 62_000)]).toEqual([true, true, false]);
  });

  it("a player action by another user 61 s on: the third save is still refused", () => {
    expect(save(A, T0)).toBe(true);
    expect(save(A, T0 + 1_000)).toBe(true);
    expect(player(B, T0 + 61_000), "B's player call opens a new 60-s window").toBe(true);
    expect(save(A, T0 + 62_000), "A's five-minute window survives B's prune").toBe(false);
  });

  it("control: five minutes on, the next save runs; and a 60-s window still expires at 60 s", () => {
    save(A, T0);
    save(A, T0 + 1_000);
    expect(save(A, T0 + 5 * 60_000)).toBe(true);
    for (let i = 0; i < PLAYER_LIMIT.limit; i++) player(B, T0 + i);
    expect(player(B, T0 + 59_000)).toBe(false);
    expect(player(B, T0 + 60_000)).toBe(true);
  });
});
