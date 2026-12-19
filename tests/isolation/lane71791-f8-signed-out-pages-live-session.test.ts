// Lane 71791, lane 71786's finding F8: /signed-out and /disconnected render <ClearUserStorage /> with
// no session check, so a browser that reaches either while signed in (Log out, sign in again, then
// Back to /signed-out) deletes the signed-in user's search copy and `clean:active@<uid>`, the marker
// an open tab uses to report a running Clean, and is told it is logged out. /login sends a live
// session to /home first (login/page.tsx); both pages now do the same.
//
// Through the real Auth.js (authz harness): Rem's live cookie, and no cookie.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { become, installSpotify, run, seedRem } from "./authz-harness";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

beforeAll(() => installSpotify());
beforeEach(async () => {
  await seedRem();
});

const pages = {
  "/signed-out": () => import("@/app/(auth)/signed-out/page"),
  "/disconnected": () => import("@/app/(auth)/disconnected/page"),
} as const;

describe("the pages after Log out and Disconnect with a live session (lane 71786 F8)", () => {
  for (const [path, load] of Object.entries(pages)) {
    it(`${path}: a signed-in browser goes to /home and never renders the clearing page`, async () => {
      await become("rem");
      const { default: Page } = await load();
      const out = await run(async () => (Page as () => unknown)());
      console.log(`[F8] ${path} signed in -> ${JSON.stringify(out).slice(0, 160)}`);
      expect(out).toMatchObject({ kind: "redirect" });
      expect(new URL((out as { to: string }).to, "http://127.0.0.1:3000").pathname).toBe("/home");
    });

    it(`control: ${path} with no session renders its page`, async () => {
      await become("anon");
      const { default: Page } = await load();
      const out = await run(async () => (Page as () => unknown)());
      expect(out.kind).toBe("value");
    });
  }
});
