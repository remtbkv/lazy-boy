// Lane 70152: the docs-drift rows of audit 70124 for findings 70124-3, -10 and -11, ported from
// lane 70124's docs-drift test. Each control pins the code fact a doc sentence states; each docs
// case holds the doc to it. Reads source files and the pure poll planner only: no store, no fetch.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { errors } from "@/lib/copy/errors";
import { BURST_MAX, INITIAL_POLL_STATE, STEADY_MS, planNextPoll } from "@/lib/now-playing-poll";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");
const gotchas = flat(read("docs/GOTCHAS.md"));
const service = read("src/lib/spotify/service.ts");
const client = read("src/lib/spotify/client.ts");

/** The flattened text of a FEATURES "### n." section. */
function featureSection(n: number): string {
  const raw = read("docs/FEATURES.md");
  const start = raw.indexOf(`### ${n}.`);
  const end = raw.indexOf("\n### ", start + 4);
  return flat(raw.slice(start, end < 0 ? undefined : end));
}

describe("lane 70152 controls: the code facts", () => {
  it("70124-3: a song Spotify keeps pinned at its end bursts BURST_MAX times, then polls at the steady cadence", () => {
    const pinned = { kind: "ok" as const, playing: { track: { id: "t" }, isPlaying: true, progressMs: 199_500, durationMs: 200_000 } };
    let s = planNextPoll(INITIAL_POLL_STATE, pinned, true);
    const delays: (number | null)[] = [s.delay];
    for (let i = 0; i < BURST_MAX + 3; i++) {
      s = planNextPoll(s.state, pinned, true);
      delays.push(s.delay);
    }
    expect(BURST_MAX).toBe(6);
    expect(STEADY_MS).toBe(15_000); // production's Phase 4a cadence (6 s on main)
    expect(delays.slice(1, 1 + BURST_MAX).every((d) => d === 700)).toBe(true);
    expect(delays.slice(1 + BURST_MAX)).toEqual([STEADY_MS, STEADY_MS, STEADY_MS]);
  });

  it("70124-10: a 403 gets one retry 500 ms later, a 429 up to 3 (fast) or 12 (patient) Retry-After waits", () => {
    expect(client).toContain("const FORBIDDEN_RETRIES = 1;");
    expect(client).toContain("const RATE_LIMIT_RETRIES = { fast: 3, patient: 12 };");
    expect(client).toContain("const HARD_BAN_S = 120;");
    // Lane 72734: a deadline that the 500 ms would pass skips the retry (HttpClient.setDeadline).
    expect(client).toMatch(/if \(res\.status === 403 && forbidden < FORBIDDEN_RETRIES(?: && (?:this\.)?fits\(500\))?\) \{\n\s+forbidden\+\+;\n\s+await sleep\(500\);/);
  });

  it("70124-11: each saved queue is its own playlist named with the save time", () => {
    // Lane 71758: 71752 A9 names it in the user's stored zone.
    expect(service).toContain('const name = errors("ER39", { time: exactTime(new Date().toISOString(), timeZone ?? undefined) });');
    expect(errors.entries.ER39).toBe("Saved queue — {time}");
  });
});

describe("lane 70152 docs: the sentences that match the controls", () => {
  it("70124-3: GOTCHAS says the boundary burst is bounded, not that it runs until Spotify moves", () => {
    expect(gotchas).not.toContain("bursts until Spotify moves");
    expect(gotchas).toContain("re-asks every 700 ms up to 6 times (`BURST_MAX`)");
  });

  it("70124-10: GOTCHAS does not say a 403 is retried with backoff like a 429", () => {
    expect(gotchas).not.toContain("retries **403** (transient rate-limit) with backoff, like 429");
    expect(gotchas).toContain("retries a **403** once, 500 ms later (`FORBIDDEN_RETRIES`)");
    expect(gotchas).toContain("A 429 is retried 3 times (patient: 12)");
  });

  it("70124-11: FEATURES' Save queue names the playlist it makes, one per save", () => {
    const save = featureSection(5);
    expect(save).not.toMatch(/to a `"Saved queue"` playlist\./);
    expect(save).toContain('`"Saved queue — <date, time>"`, one per save');
  });
});
