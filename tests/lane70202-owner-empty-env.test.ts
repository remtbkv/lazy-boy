// Lane 70202, mutant O6: .env.example ships `SPOTIFY_OWNER_ID=` blank, so a dev server or a
// deploy that copied it has the variable set to "", not unset. owner.ts:13 reads it with `||`,
// so "" falls through to the stored me_id. Written with `??`, "" would be taken as the owner,
// `if (!owner) return true` would follow, and any Spotify account could sign in and overwrite
// the owner's token row. No test held this: the suite deletes the variable or sets "rem".
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOwnerSignIn } from "@/lib/owner";
import { rawClient, resetStore } from "./adversarial/helpers";

async function setMeId(id: string): Promise<void> {
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('me_id', ?)", args: [id] });
}

beforeEach(async () => {
  await resetStore();
});

afterEach(() => {
  delete process.env.SPOTIFY_OWNER_ID;
});

describe("isOwnerSignIn with SPOTIFY_OWNER_ID set but blank", () => {
  it("falls back to the stored me_id: the owner passes, a friend is refused", async () => {
    process.env.SPOTIFY_OWNER_ID = "";
    await setMeId("rem");
    expect(await isOwnerSignIn("rem")).toBe(true);
    expect(await isOwnerSignIn("friend")).toBe(false);
  });
});
