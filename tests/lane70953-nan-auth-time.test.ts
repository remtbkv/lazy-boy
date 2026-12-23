// Lane 70953, finding 70953-1: checkIdentity's expiry rung lets auth_time NaN through.
// src/lib/identity.ts:55 "A session lasts 30 days from its sign-in, enforced by `auth_time`" and
// identity.ts:84 at 626ad9ff^ refuses only a non-number or a number past a bound; NaN is a number and fails
// both comparisons, so a claim naming no sign-in moment is never expired and reaches the lookup.
// Shrunk from seed 461139, case 52 of lane70953-identity-props.test.ts (176 of 15000 cases over
// seeds 461139, 20261215 and 12648430, all shrinking to this one case).
// Pure: no store, no fetch.
import { describe, expect, it } from "vitest";
import { checkIdentity, type IdentityLookup } from "@/lib/identity";

const A = "aaaaaaaaaaaa";
const NOW = 1_800_000_000_000;
const NOW_S = Math.floor(NOW / 1000);
const opts = { now: NOW, signups: "invite" as const };

function counting() {
  const calls: string[] = [];
  const lookup: IdentityLookup = async (uid) => {
    calls.push(uid);
    return { status: "active", sessionEpoch: 0, isAdmin: true };
  };
  return { calls, lookup };
}

describe("checkIdentity: an auth_time that names no moment is expired", () => {
  it("70953-1: auth_time NaN is refused as expired, without a lookup", async () => {
    const { calls, lookup } = counting();
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NaN }, lookup, opts)).toEqual({ kind: "refused", reason: "expired" });
    expect(calls).toEqual([]);
  });

  it("control: Infinity and -Infinity are refused as expired, a live whole second is allowed", async () => {
    for (const at of [Infinity, -Infinity]) {
      const { calls, lookup } = counting();
      expect(await checkIdentity({ uid: A, ep: 0, auth_time: at }, lookup, opts)).toEqual({ kind: "refused", reason: "expired" });
      expect(calls).toEqual([]);
    }
    const { calls, lookup } = counting();
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NOW_S - 60 }, lookup, opts)).toEqual({ kind: "allowed", uid: A, admin: true });
    expect(calls).toEqual([A]);
  });
});
