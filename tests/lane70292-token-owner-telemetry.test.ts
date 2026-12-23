// Lane 70292, finding 70201-1 (from lane 70201's lane70201-token-owner-telemetry test).
// src/lib/spotify/client.ts bearer() awaited the `token-owner` isolation row's telemetry write
// before it threw TokenOwnerError, so a refused token waited on the telemetry host before the
// user's request could fail, against db.ts's "A user path never awaits this client" and GOTCHAS
// "Two clients". c41178d (70128-6) moved userCache's cache-stamp caller onto afterResponse();
// the token-owner caller now rides it too. Same harness as lane 70193's user-cache test: after()
// collects its callbacks the way Next holds them until the response is out, and the telemetry
// write is held until the test lets it go, standing in for a frozen telemetry host.
// No store, no network: @/lib/db is a stub and fetch is stubbed to record any Spotify call.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A, B } from "./isolation/harness";

const held = vi.hoisted(() => ({ hold: true, release: [] as (() => void)[], tasks: [] as (() => unknown)[] }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void held.tasks.push(task) }));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: vi.fn(() => (held.hold ? new Promise<void>((r) => held.release.push(r)) : Promise.resolve())),
  logSpotifyRequest: vi.fn(async () => {}),
  getApiLogSummary: vi.fn(async () => []),
  setSpotifyCooldownUntil: vi.fn(async () => {}),
}));
const { spotifyClient, TokenOwnerError } = await import("@/lib/spotify");
const { recordClientMetrics } = await import("@/lib/db");

function letTelemetryGo() {
  for (const r of held.release.splice(0)) r();
}
/** The response has gone out: run what after() was handed, the telemetry host answering again. */
async function drainAfter() {
  letTelemetryGo();
  held.hold = false;
  while (held.tasks.length) await Promise.all(held.tasks.splice(0).map((t) => t()));
}

const sent: string[] = [];
const WAIT_MS = 1_000;

beforeEach(() => {
  held.tasks.length = 0;
  held.hold = true;
  sent.length = 0;
  vi.mocked(recordClientMetrics).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    sent.push(String(input));
    return Response.json({ id: "someone" });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("a refused token and a frozen telemetry host, lane 70292 (70201-1)", () => {
  it("the refusal reaches the caller without waiting on the isolation row's write", async () => {
    const outcome = spotifyClient(A, { uid: B, accessToken: "at-b" })
      .me()
      .then(
        () => "resolved",
        (e) => (e instanceof TokenOwnerError ? "refused" : `other: ${String(e)}`),
      );
    const waited = new Promise<string>((r) => setTimeout(() => r(`still waiting after ${WAIT_MS} ms`), WAIT_MS));
    const first = await Promise.race([outcome, waited]);
    letTelemetryGo();
    await outcome;
    await drainAfter();
    expect(first).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("control: with telemetry answering, the token-owner row for A is written once after() drains", async () => {
    held.hold = false;
    await expect(spotifyClient(A, { uid: B, accessToken: "at-b" }).me()).rejects.toBeInstanceOf(TokenOwnerError);
    await drainAfter();
    expect(sent).toEqual([]);
    expect(vi.mocked(recordClientMetrics).mock.calls.map((c) => [c[0][0].meta, c[1]])).toEqual([
      ["token-owner", undefined], // no uid in the row (lane 71551)
    ]);
  });
});
