// Lane 70706 (hand-mutant pass over the Playlists pages since 70173). Both pages open the store of
// the uid their own gate returned: `const store = forUser((await requirePageUser()).uid);`
// (playlists/page.tsx:24, playlists/[id]/page.tsx:30). With the gate kept but the store taken
// from Phase 1's owner (D8, G2: `(await requirePageUser()) && forUser(phase1Owner()!)`) every
// existing test passes, because each mocks the gate as the owner. This pins the uid the page reads:
// a gated uid that is not the owner's gets forUser's refusal ("no database is mapped to user"),
// never the owner's playlists. Unreachable end to end in Phase 1 (ownerOnlyLookup admits
// OWNER_UID alone), so the case holds the page's own line, the second fence behind the gate.
//
// Real pages over the throwaway store (seeded as the owner's); the gate is mocked and returns
// whichever uid the case sets.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore, track } from "./adversarial/helpers";
import { mintUid } from "@/lib/identity";

const gate = vi.hoisted(() => ({ uid: "" }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: gate.uid, admin: false }) }));

const store = ownerStore();
const FRIEND = mintUid("bbbbbbbbbbbb");

const { default: GridPage } = await import("@/app/(app)/playlists/page");
const { default: DetailPage } = await import("@/app/(app)/playlists/[id]/page");
await rawClient();

describe("70706: the Playlists pages read the store of the uid their gate returned", () => {
  beforeEach(async () => {
    await resetStore();
    await store.storePlaylists([{ id: "rem-pl", name: "Rem only", ownerId: "me", image: null, trackCount: 1 }], "me");
    await store.storePlaylistTracks("rem-pl", [track("A")], "snap-r");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("the grid, gated as a friend: forUser refuses, the owner's playlists are never handed out (G2)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    gate.uid = FRIEND;
    const r = await GridPage().then(
      () => "rendered",
      (e: Error) => e.message,
    );
    console.log(`[70706 G2] friend -> ${r}`);
    expect(r).toMatch(/no database is mapped to user/);
  });

  it("the detail page, gated as a friend: forUser refuses, the owner's cached tracks are never read (D8)", async () => {
    gate.uid = FRIEND;
    const r = await DetailPage({ params: Promise.resolve({ id: "rem-pl" }) }).then(
      () => "rendered",
      (e: Error) => e.message,
    );
    console.log(`[70706 D8] friend -> ${r}`);
    expect(r).toMatch(/no database is mapped to user/);
  });

  it("control: gated as the owner, both pages render", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    gate.uid = ownerUid() as string;
    await expect(GridPage()).resolves.toBeTruthy();
    await expect(DetailPage({ params: Promise.resolve({ id: "rem-pl" }) })).resolves.toBeTruthy();
  });
});
