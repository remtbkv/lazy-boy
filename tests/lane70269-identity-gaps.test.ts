// Lane 70269, finding 70157-6 (ported from lane 70157's lane70157-identity-gaps.test.ts).
// Three rules in src/lib/identity.ts had no test: newUid draws from all 32 base32 characters
// (60 random bits, I03), a malformed OWNER_UID is no owner (I04), and SIGNUPS is "invite" only
// when it says so (I12). Each case below passes at main and fails on the mutant in its title;
// the control passes on all three mutants.
// Pure functions: no store, no fetch.
import { afterEach, describe, expect, it } from "vitest";
import { isUidShape, newUid, ownerUid, phase1Owner, signupsMode } from "@/lib/identity";

const SIGNUPS = process.env.SIGNUPS;
const OWNER_UID = process.env.OWNER_UID;
afterEach(() => {
  if (SIGNUPS === undefined) delete process.env.SIGNUPS;
  else process.env.SIGNUPS = SIGNUPS;
  if (OWNER_UID === undefined) delete process.env.OWNER_UID;
  else process.env.OWNER_UID = OWNER_UID;
});

describe("newUid", () => {
  it("I03 (b & 15): draws from all 32 base32 characters (60 random bits, not 48)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) for (const c of newUid()) seen.add(c);
    // 4800 draws: the chance a given character never shows is (31/32)^4800, about 1e-66.
    expect(seen.size).toBe(32);
  });
});

describe("ownerUid / phase1Owner", () => {
  it("I04 (v ?? null): a malformed OWNER_UID is no owner (null), not a uid the gates then fail to mint", () => {
    for (const bad of ["not-a-uid", "OWNEROWNEROW", " ownerownerow", "ownerownerow\n"]) {
      process.env.OWNER_UID = bad;
      expect(ownerUid()).toBeNull();
      expect(phase1Owner()).toBeNull();
    }
  });
});

describe("signupsMode", () => {
  it('I12 (!== "owner"): SIGNUPS unset or anything but "invite" is owner-only', () => {
    delete process.env.SIGNUPS;
    expect(signupsMode()).toBe("owner");
    process.env.SIGNUPS = "";
    expect(signupsMode()).toBe("owner");
    process.env.SIGNUPS = "open";
    expect(signupsMode()).toBe("owner");
  });
});

describe("control", () => {
  it("well-formed inputs: a uid-shaped newUid, a well-formed OWNER_UID is the owner, SIGNUPS names its mode", () => {
    for (let i = 0; i < 50; i++) expect(isUidShape(newUid())).toBe(true);
    process.env.OWNER_UID = "ownerownerow";
    expect(ownerUid()).toBe("ownerownerow");
    expect(phase1Owner()).toBe("ownerownerow");
    process.env.SIGNUPS = "invite";
    expect(signupsMode()).toBe("invite");
    process.env.SIGNUPS = "owner";
    expect(signupsMode()).toBe("owner");
  });
});
