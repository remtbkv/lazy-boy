// Lane 70202, finding 70202-4 (test written by lane 70976): sessionFields copies the identity
// verdict's admin flag onto the session (session-gate.ts, `admin: verdict.admin`). identity.test.ts
// calls it only for an admin, so `admin: true` there passed the suite; on it every session is
// admin and /usage (usage/page.tsx, `if (!user.admin) notFound()`) opens for a friend once
// friends can sign in. Both verdicts are pinned here.
import { describe, expect, it } from "vitest";
import { mintUid } from "@/lib/identity";
import { sessionFields } from "@/lib/session-gate";

const OWNER = "aaaaaaaaaaaa";
const FRIEND = "bbbbbbbbbbbb";

describe("sessionFields carries the verdict's admin flag", () => {
  it("an allowed non-admin gets a session without admin", () => {
    const fields = sessionFields({ kind: "allowed", uid: mintUid(FRIEND), admin: false });
    expect(fields).toEqual({ uid: FRIEND, admin: false });
    expect(fields.admin).not.toBe(true);
  });

  it("an allowed admin gets a session with admin", () => {
    expect(sessionFields({ kind: "allowed", uid: mintUid(OWNER), admin: true })).toEqual({ uid: OWNER, admin: true });
  });
});
