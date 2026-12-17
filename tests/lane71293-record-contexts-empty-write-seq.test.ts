// Lane 71373 (finding 71293-2, from lane 71293's mutant sample of db.ts). syncRecentPlays calls
// store.recordContexts(resolved) on every tick (src/lib/sync/history.ts), and `resolved` is empty
// on a steady tick. recordContexts' guard at src/lib/db.ts:1068 `if (contexts.length === 0) return;`
// keeps that call from writing write_seq; without it every steady tick bumps the marker, one
// billed row, and changes every userCache key built on it (db.ts:1023-1026). No test held
// write_seq still across an empty call: the guard replaced by `if (false) return;` passed the full
// suite. The library side's twin is tests/lane8574-library-sync-orphan-after-throw.test.ts:102.
// Real store on the throwaway local file tests/setup.ts points at. No fetch, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

async function writeSeq() {
  const c = await rawClient();
  return (await c.execute("SELECT value FROM meta WHERE key = 'write_seq'")).rows[0]?.value;
}

describe("71293-2: recordContexts with nothing to record leaves write_seq alone", () => {
  beforeEach(resetStore);

  it("an empty list writes no write_seq", async () => {
    // A real context write first, so the marker exists and this read is known to see it move.
    const start = await writeSeq();
    await store.recordContexts([{ uri: "spotify:album:x", name: "Album X", type: "album" }]);
    const before = await writeSeq();
    expect(before).not.toBe(start);

    await store.recordContexts([]);
    expect(await writeSeq()).toBe(before);
  });
});
