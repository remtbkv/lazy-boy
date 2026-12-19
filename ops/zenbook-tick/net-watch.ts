// What the worker knows of its own network (design c, lane 71781 §4c rules 1 and 2; lane 71797).
// worker.ts wraps the process's fetch with `wrap`, so every Spotify call the tick makes (the
// spotify client calls the global fetch at call time) reports here: a call that got any answer,
// whatever its status, proves the network; one that got none (DNS, a reset, a timeout or the
// step's abort) marks a failure. The lease client's failures count as the worker's own too.
import type { NetWatch } from "@/lib/sync/handoff";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const SPOTIFY = /^https:\/\/api\.spotify\.com\//;

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

export class WorkerNet implements NetWatch {
  spotifyOkAt = 0;
  spotifyFailAt = 0;

  constructor(private readonly leaseFailAt: () => number = () => 0) {}

  wrap(inner: FetchLike): FetchLike {
    return async (input, init) => {
      const spotify = SPOTIFY.test(urlOf(input));
      try {
        const res = await inner(input, init);
        if (spotify) this.spotifyOkAt = Date.now();
        return res;
      } catch (e) {
        if (spotify) this.spotifyFailAt = Date.now();
        throw e;
      }
    };
  }

  /** handoff.ts workerQueue: a Spotify call or a lease failed at or after `at`. */
  failedSince(at: number): boolean {
    return this.spotifyFailAt >= at || this.leaseFailAt() >= at;
  }

  /** Rule 1's Spotify half: the last Spotify call got an answer (or none was made yet). */
  spotifyReachable(): boolean {
    return this.spotifyFailAt === 0 || this.spotifyOkAt > this.spotifyFailAt;
  }
}
