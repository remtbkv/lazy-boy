// Lane 71253 (hand mutants I3, I4 over src/lib/identity.ts since dc08bc65): docs/SECURITY.md:55
// says the identity check refuses a sign-in "stamped more than 5 minutes ahead", and identity.ts:58-59
// "A cookie stamped further ahead than this is forged or from a broken clock." with
// `const FUTURE_SKEW_S = 5 * 60;`. The only future case, identity.test.ts:89, is an hour ahead, so
// `50 * 60` (I3) and `at - nowS >= FUTURE_SKEW_S` (I4) both pass. This pins the 5-minute edge.
// Pure: no store, no fetch.
// Finding 71253-2, landed by lane 71286.
import { describe, expect, it } from "vitest";
import { checkIdentity, type IdentityLookup } from "@/lib/identity";

const A = "aaaaaaaaaaaa";
const NOW = 1_800_000_000_000;
const NOW_S = Math.floor(NOW / 1000);
const lookup: IdentityLookup = async (uid) => (uid === A ? { status: "active", sessionEpoch: 0, isAdmin: true } : null);
const opts = { now: NOW, signups: "invite" as const };

describe("checkIdentity at the 5-minute future edge", () => {
  it("a sign-in stamped exactly 5 minutes ahead is allowed", async () => {
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NOW_S + 300 }, lookup, opts)).toEqual({
      kind: "allowed",
      uid: A,
      admin: true,
    });
  });

  it("one second further ahead is refused as expired", async () => {
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NOW_S + 301 }, lookup, opts)).toEqual({
      kind: "refused",
      reason: "expired",
    });
  });
});
