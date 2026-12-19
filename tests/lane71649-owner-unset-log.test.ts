// Lane 71649, finding 71542-1. On a new install with SPOTIFY_OWNER_ID unset and no stored me_id,
// src/lib/owner.ts `if (!owner) return false;` refuses the owner's own first sign-in, and /login
// shows "only its owner's Spotify account can connect." Nothing named the unset variable: auth.ts
// logs its OWNER_UID refusal, this branch was silent. It now logs one line naming
// SPOTIFY_OWNER_ID (no account id) and still refuses.
// Real: owner.ts, identity.ts, db.ts against the throwaway test store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOwnerSignIn } from "@/lib/owner";
import { rawClient, resetStore } from "./adversarial/helpers";

beforeEach(async () => {
  delete process.env.SPOTIFY_OWNER_ID;
  await resetStore();
});

afterEach(() => {
  delete process.env.SPOTIFY_OWNER_ID;
  vi.restoreAllMocks();
});

describe("71649: the unset-owner refusal names SPOTIFY_OWNER_ID", () => {
  it("no SPOTIFY_OWNER_ID and no stored me_id: refuses and logs once, naming the variable", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isOwnerSignIn("rem-spotify-id")).toBe(false);
    expect(err).toHaveBeenCalledTimes(1);
    const line = err.mock.calls[0].map(String).join(" ");
    expect(line).toContain("SPOTIFY_OWNER_ID");
    expect(line).not.toContain("rem-spotify-id");
  });

  it("control: a stored me_id answers without that log", async () => {
    const c = await rawClient();
    await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('me_id', ?)", args: ["rem"] });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isOwnerSignIn("friend")).toBe(false);
    expect(await isOwnerSignIn("rem")).toBe(true);
    expect(err).not.toHaveBeenCalled();
  });
});
