// Lane 71470, finding 70429-12 (Rem decided Dec 18, 7:08 AM: fail closed). docs/SECURITY.md says
// the signIn callback (src/lib/owner.ts) "refuses every Spotify account but `SPOTIFY_OWNER_ID`
// (falling back to the owner's stored `me_id`)". owner.ts answered `if (!owner) return true;` when
// neither existed, so on an empty store any Spotify account could sign in and write its token over
// the owner's row. With neither, there is no owner to match, so sign-in is refused.
// Real: owner.ts, identity.ts, db.ts against the throwaway test store.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOwnerSignIn } from "@/lib/owner";
import { rawClient, resetStore } from "./adversarial/helpers";

async function setMeId(id: string): Promise<void> {
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('me_id', ?)", args: [id] });
}

beforeEach(async () => {
  delete process.env.SPOTIFY_OWNER_ID;
  await resetStore();
});

afterEach(() => {
  delete process.env.SPOTIFY_OWNER_ID;
});

describe("71470: isOwnerSignIn fails closed", () => {
  it("no SPOTIFY_OWNER_ID and no stored me_id: every account is refused", async () => {
    expect(await isOwnerSignIn("anyone")).toBe(false);
    expect(await isOwnerSignIn("rem")).toBe(false);
    expect(await isOwnerSignIn(undefined)).toBe(false);
  });

  it("SPOTIFY_OWNER_ID set, empty store: only that id is admitted", async () => {
    process.env.SPOTIFY_OWNER_ID = "rem";
    expect(await isOwnerSignIn("rem")).toBe(true);
    expect(await isOwnerSignIn("friend")).toBe(false);
    expect(await isOwnerSignIn(undefined)).toBe(false);
  });

  it("stored me_id only: only that id is admitted", async () => {
    await setMeId("rem");
    expect(await isOwnerSignIn("rem")).toBe(true);
    expect(await isOwnerSignIn("friend")).toBe(false);
    expect(await isOwnerSignIn(undefined)).toBe(false);
  });
});
