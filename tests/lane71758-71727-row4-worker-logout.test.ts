// Lane 71758 (continued by 71830), lane 71727 row 4: /privacy says "Log out signs you out on every
// browser and stops recording your listening". Log out deletes the user's token row
// (app-db endSessionsAndCapture) and leaves them active, so the Zenbook worker's claim still takes
// them; its lease client then handed the step the access token it held, until that token's last
// minute, about an hour of recording after Log out. The claim reads the token blob (CLAIMED_COLS,
// LEFT JOIN user_tokens): a claimed row with no blob now gets no token and the held one is dropped,
// so the next tick makes no Spotify call for that user.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mintUid } from "@/lib/identity";
import { fakeLease, fakeSpotify, memoryQueue, memoryStore, memoryTelemetry } from "../ops/zenbook-tick/dry-run";
import { workerTickDeps } from "../ops/zenbook-tick/deps";
import { LeaseClient } from "../ops/zenbook-tick/lease-client";
import { WorkerNet } from "../ops/zenbook-tick/net-watch";
import { TickWorker } from "../ops/zenbook-tick/worker";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("71727 row 4: the worker stops a user whose token row is gone at the next tick", () => {
  it("lease a token, delete the token row, the next tick makes no Spotify call for that user", async () => {
    const admin = mintUid("aaaaaaaaaaaa");
    const friend = mintUid("bbbbbbbbbbbb");
    let clock = Date.now();
    const now = () => clock;
    const mq = memoryQueue(
      [
        { uid: admin, isAdmin: true },
        { uid: friend, isAdmin: false },
      ],
      clock,
    );
    const stores = { [admin]: memoryStore(), [friend]: memoryStore() };
    const spotify = fakeSpotify(now);
    const leaseApi = fakeLease(now);
    const lease = new LeaseClient({ url: "https://lease.invalid/api/cron/lease", secret: "x".repeat(32), fetch: leaseApi.fetch, now: () => Date.now() });
    const net = new WorkerNet(() => lease.lastFailAt);
    vi.stubGlobal("fetch", net.wrap(spotify.fetch));
    const telemetry = memoryTelemetry();
    telemetry.seat();
    const worker = new TickWorker({
      lease,
      net,
      probeSpotify: async () => true,
      log: () => {},
      deps: (after, signups) =>
        workerTickDeps({
          tokenFor: (uid) => lease.tokenFor(uid),
          dropToken: (uid) => lease.drop(uid),
          net,
          after,
          signups,
          queue: mq.queue,
          storeFor: (u) => stores[u.uid].store,
          budgetMode: async () => "normal",
          now,
        }),
    });
    const friendCalls = () => spotify.calls.filter((c) => c.bearer === `at-${friend}`).length;
    try {
      const first = (await worker.once()) as { ran: boolean; codes?: Record<string, number> };
      expect(first.ran).toBe(true);
      expect(first.codes?.ok).toBe(2);
      const before = friendCalls();
      expect(before, "the friend's first step ran on the leased token").toBeGreaterThan(0);

      // Log out: the friend's token row goes; the row stays active and due.
      mq.rows.get(friend)!.hasToken = false;
      clock += 181_000; // past the two minutes each step is released for
      const second = (await worker.once()) as { ran: boolean; codes?: Record<string, number> };
      console.log(`71727-4 second tick=${JSON.stringify(second)} friend calls ${before} -> ${friendCalls()}`);
      expect(second.ran).toBe(true);
      expect(friendCalls(), "no Spotify call with the friend's token after Log out").toBe(before);
      expect(second.codes?.["no-token"], "the friend's step is no-token").toBe(1);
      expect(lease.expiringWithin(10 * 3_600_000), "the held token is gone").not.toContain(friend);
      expect(stores[admin].handed.length, "the admin is still served").toBeGreaterThan(0);
    } finally {
      telemetry.restore();
    }
  }, 30_000);
});
