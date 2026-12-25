// Lane 72777 (J3 of the Jan 7, 2027 build list): Disconnect, Usage and Requests to join show the playing song in
// the header, so each needs Spotify's logo (Developer Policy II.4.1). Lane 72781: the header carries it (Rem, Dec 24:
// "not in every literal view that you go onto"). Known answer on the rendered pages: no logo, the title first.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const gate = vi.hoisted(() => ({ value: { uid: "aaaaaaaaaaaa", admin: true } }));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => gate.value, requireActionUser: async () => gate.value }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/app-db", async (orig) => ({ ...(await orig<typeof import("@/lib/app-db")>()), listRequests: async () => [] }));
vi.mock("@/lib/db", async (orig) => ({ ...(await orig<typeof import("@/lib/db")>()), forUser: () => ({ getCaptureHealth: async () => null }) }));

async function row(page: Promise<{ default: () => Promise<React.ReactNode> }>) {
  const html = renderToStaticMarkup(await (await page).default());
  expect(html).not.toContain("data-spotify-mark");
  return html.match(/<main[^>]*><h1[^>]*>([^<]*)<\/h1>/)?.[1];
}

beforeEach(() => void (gate.value = { uid: "aaaaaaaaaaaa", admin: true }));

describe("72777, 72781: Disconnect, Requests to join and Usage leave the logo to the header", () => {
  it("Disconnect, for Rem and for a friend", async () => {
    for (const admin of [true, false]) {
      gate.value = { uid: "aaaaaaaaaaaa", admin };
      expect(await row(import("@/app/(app)/disconnect/page"))).toBe(copy("AC10"));
    }
  });
  it("Requests to join", async () => {
    expect(await row(import("@/app/(app)/admin/requests/page"))).toBe(copy("AD1"));
  });
  it("Usage", async () => {
    expect(await row(import("@/app/(app)/usage/page"))).toBe("Usage");
  });
});
