// Lane 71552 (finding 70532-2, decided by lane 71590, DECIDED.md Q75 option (a)): storePlaylists'
// `storePlaylists-diff` console.log (src/lib/db.ts) printed a playlist's old and new name, or its
// owner's old and new Spotify user id, into Vercel's logs on every sync whose list moved. For
// name and ownerId the line now names the changed field only; the artwork diagnostic keeps its
// image values, and the line still fires on the same syncs. Runs the real store (ownerStore over
// the throwaway local file tests/setup.ts names, no network).
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();

const OLD_NAME = "songs for my therapist appointment";
const NEW_NAME = "breakup with Jordan, Oct 2026";
const OLD_OWNER = "friend-old-spotify-id";
const NEW_OWNER = "friend-new-spotify-id";
const OLD_IMAGE = "https://mosaic.scdn.co/p2-a";
const NEW_IMAGE = "https://mosaic.scdn.co/p2-ROTATED";

const pl = (id: string, over: Partial<{ name: string; ownerId: string; image: string }> = {}) => ({
  id,
  name: `List ${id}`,
  ownerId: "me",
  image: `https://mosaic.scdn.co/${id}-a`,
  trackCount: 3,
  ...over,
});

let logSpy: MockInstance<typeof console.log>;

function diffLines(): string[] {
  return logSpy.mock.calls
    .map((args) => args.map(String).join(" "))
    .filter((line) => line.includes("storePlaylists-diff"));
}

describe("the storePlaylists-diff line names name/ownerId changes without their values (70532-2)", () => {
  beforeEach(async () => {
    await resetStore();
    await store.storePlaylists([pl("p1"), pl("p2", { name: OLD_NAME, ownerId: OLD_OWNER, image: OLD_IMAGE })], "me");
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  }, 60_000);

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("a rename logs the field name and neither the old nor the new name", async () => {
    await store.storePlaylists([pl("p1"), pl("p2", { name: NEW_NAME, ownerId: OLD_OWNER, image: OLD_IMAGE })], "me");
    const lines = diffLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).firstDiff.field).toBe("name");
    expect(lines[0]).not.toContain(OLD_NAME);
    expect(lines[0]).not.toContain(NEW_NAME);
  });

  it("an owner change logs the field name and neither Spotify user id", async () => {
    await store.storePlaylists([pl("p1"), pl("p2", { name: OLD_NAME, ownerId: NEW_OWNER, image: OLD_IMAGE })], "me");
    const lines = diffLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).firstDiff.field).toBe("ownerId");
    expect(lines[0]).not.toContain(OLD_OWNER);
    expect(lines[0]).not.toContain(NEW_OWNER);
  });

  it("control: a rotated cover still logs both image values (the artwork diagnostic stays)", async () => {
    await store.storePlaylists([pl("p1"), pl("p2", { name: OLD_NAME, ownerId: OLD_OWNER, image: NEW_IMAGE })], "me");
    const lines = diffLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).firstDiff).toMatchObject({
      playlistId: "p2",
      field: "image",
      cached: OLD_IMAGE,
      incoming: NEW_IMAGE,
    });
  });
});
