// docs/FRIENDS.md §4, §10: the Friends page as React renders it. With FRIENDS_LINKING off a pair
// already linked shows no enabled Compare control (the server refuses them anyway); on, they work.
// The diff's tabs name what was compared: my library against their public playlists, or one
// playlist of mine against one of theirs.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FriendsView } from "@/lib/app-db";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/(app)/friends/actions", () => {
  const ok = async () => ({ ok: true });
  return {
    answerFriendAction: ok,
    compareLibrariesAction: ok,
    comparePlaylistsAction: ok,
    createFriendCodeAction: ok,
    friendPlaylistsAction: ok,
    redeemFriendCodeAction: ok,
    removeFriendAction: ok,
    saveFriendDiffAction: ok,
    setDoNotDisturbAction: ok,
  };
});

const VIEW: FriendsView = {
  code: null,
  dnd: false,
  links: [{ other: "u-bee", state: "linked", askedByMe: false, otherName: "Bee", myName: "Ay", otherActive: true, theyReadAt: null }],
  sent: [],
  received: [],
};

async function buttons(linking: boolean): Promise<{ label: string; disabled: boolean }[]> {
  const { FriendsClient } = await import("@/app/(app)/friends/friends-client");
  const html = renderToStaticMarkup(createElement(FriendsClient, { view: VIEW, on: true, linking }));
  return [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map((m) => ({ label: m[2].replace(/<[^>]+>/g, ""), disabled: /\sdisabled=""/.test(m[1]) }));
}

describe("a linked pair's controls follow FRIENDS_LINKING", () => {
  it("off: Compare with your library and Compare playlists are disabled; Unlink still works", async () => {
    const b = await buttons(false);
    expect(b.filter((x) => x.label.startsWith("Compare"))).toEqual([
      { label: "Compare with your library", disabled: true },
      { label: "Compare playlists", disabled: true },
    ]);
    expect(b.find((x) => x.label === "Unlink")).toEqual({ label: "Unlink", disabled: false });
  });

  it("on: both Compare controls are enabled", async () => {
    const b = await buttons(true);
    expect(b.filter((x) => x.label.startsWith("Compare")).every((x) => !x.disabled)).toBe(true);
    expect(b.filter((x) => x.label.startsWith("Compare"))).toHaveLength(2);
  });
});

describe("the diff's tab labels name what was compared", () => {
  it("my library against their public playlists, or my playlist against theirs", async () => {
    const { sideLabels } = await import("@/app/(app)/friends/friends-client");
    expect(sideLabels("Bee", "library")).toEqual({ onlyMine: "Only in your library", onlyTheirs: "Only in Bee's playlists", shared: "In both" });
    expect(sideLabels("Bee", "playlists")).toEqual({ onlyMine: "Only in your playlist", onlyTheirs: "Only in Bee's playlist", shared: "In both" });
  });
});
