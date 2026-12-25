// Lane 72777 (J3 of the Jan 7, 2027 build list): Disconnect, Usage and Requests to join show the playing song in
// the header, so each carries Spotify's logo (Developer Policy II.4.1) in its first row, as lane 72744 puts it on
// Home, Playlists, a playlist and Friends. Known answer on the rendered pages: one logo, in the title's row.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ value: { uid: "aaaaaaaaaaaa", admin: true } }));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => gate.value, requireActionUser: async () => gate.value }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/app-db", async (orig) => ({ ...(await orig<typeof import("@/lib/app-db")>()), listRequests: async () => [] }));
vi.mock("@/lib/db", async (orig) => ({ ...(await orig<typeof import("@/lib/db")>()), forUser: () => ({ getCaptureHealth: async () => null }) }));

async function row(page: Promise<{ default: () => Promise<React.ReactNode> }>) {
  const html = renderToStaticMarkup(await (await page).default());
  expect(html.match(/data-spotify-mark/g)).toHaveLength(1);
  return html.match(/<main[^>]*><div class="flex items-center justify-between gap-3"><h1[^>]*>([^<]*)<\/h1><a href="([^"]*)"[^>]*data-spotify-mark/)?.slice(1);
}

beforeEach(() => void (gate.value = { uid: "aaaaaaaaaaaa", admin: true }));

describe("72777: Spotify's logo in the first row of the pages lane 72744 left", () => {
  it("Disconnect, for Rem and for a friend", async () => {
    for (const admin of [true, false]) {
      gate.value = { uid: "aaaaaaaaaaaa", admin };
      expect(await row(import("@/app/(app)/disconnect/page"))).toEqual(["Disconnect", "https://open.spotify.com"]);
    }
  });
  it("Requests to join", async () => {
    expect(await row(import("@/app/(app)/admin/requests/page"))).toEqual(["Requests to join", "https://open.spotify.com"]);
  });
  it("Usage", async () => {
    expect(await row(import("@/app/(app)/usage/page"))).toEqual(["Usage", "https://open.spotify.com"]);
  });
});
