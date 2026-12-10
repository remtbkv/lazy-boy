// Lane 70218 (finding 70154-4, ported from lane 70154's mutant 21 pin): checkIdentity's 30-day
// bound (src/lib/identity.ts `nowS - at > SESSION_MAX_AGE_S`) is tested one second either side in
// identity.test.ts but not at the second itself, so `>=` passed the suite. A sign-in exactly
// SESSION_MAX_AGE_S old is still a session today; this pins that edge. The control (one second
// older is refused) holds whichever way the edge goes, and fails if the bound is loosened.
import { describe, expect, it } from "vitest";
import { checkIdentity, SESSION_MAX_AGE_S, type IdentityLookup } from "@/lib/identity";

const A = "aaaaaaaaaaaa";
const NOW = 1_800_000_000_000;
const NOW_S = Math.floor(NOW / 1000);
const lookup: IdentityLookup = async (uid) => (uid === A ? { status: "active", sessionEpoch: 0, isAdmin: true } : null);
const opts = { now: NOW, signups: "invite" as const };

describe("checkIdentity at exactly 30 days", () => {
  it("a sign-in exactly SESSION_MAX_AGE_S old is allowed", async () => {
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NOW_S - SESSION_MAX_AGE_S }, lookup, opts)).toEqual({
      kind: "allowed",
      uid: A,
      admin: true,
    });
  });

  it("control: one second older is refused as expired", async () => {
    expect(await checkIdentity({ uid: A, ep: 0, auth_time: NOW_S - SESSION_MAX_AGE_S - 1 }, lookup, opts)).toEqual({
      kind: "refused",
      reason: "expired",
    });
  });
});
