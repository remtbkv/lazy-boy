// Lane 71755, finding 71737 F4: instrumentation.ts files every server error in client_metrics with
// no user and 200 characters of the raw message. A NULL user_id passes /usage's error list, the
// backup filter and the deletion step, so whatever the message named stayed up to 90 days. Now the
// message is scrubbed (error-scrub.ts) before it is cut and written.
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrubErrorMessage } from "@/lib/error-scrub";

const metas: string[] = [];
vi.mock("@/lib/db", () => ({
  recordClientMetrics: async (rows: { meta: string }[]) => void metas.push(...rows.map((r) => r.meta)),
}));

const UID = "k3jx7qa2mbvc";
const PLAYLIST = "37i9dQZF1DXcBWIGoYBM5M";

afterEach(() => {
  metas.length = 0;
  vi.unstubAllEnvs();
});

describe("71737 F4: scrubErrorMessage", () => {
  it.each([
    [`no such user ${UID}`, "no such user [id]"],
    [`store lb-u-${UID} refused`, "store [id] refused"],
    [`restored lb-u-${UID}-r2 has no owner`, "restored [id] has no owner"],
    [`key lock:spotify_refresh:${UID} held`, "key lock:spotify_refresh:[id] held"],
    [`Spotify 404 on /playlists/${PLAYLIST}/items?limit=100`, "Spotify 404 on /playlists/[id]/items?[id]"],
    ["Spotify 400 on /search?q=sade%20smooth%20operator&type=track", "Spotify 400 on /search?[id]"],
    ["Spotify 404 on /users/jane.doe-99/playlists", "Spotify 404 on /users/[id]/playlists"],
    ["uri spotify:track:4uLU6hMCjMI75M1A2tKUQC gone", "uri spotify:track:[id] gone"],
    ["request from jane.doe+lb@example.co.uk refused", "request from [id] refused"],
    ["Server returned HTTP status 500", "Server returned HTTP status 500"],
    ["fetch failed: ECONNRESET", "fetch failed: ECONNRESET"],
  ])("%s", (input, want) => {
    expect(scrubErrorMessage(input)).toBe(want);
  });

  it("a 12-letter word is hidden too (the cost of catching every uid)", () => {
    expect(scrubErrorMessage("successfully wrote")).toBe("[id] wrote");
  });
});

describe("71737 F4: the server-error row instrumentation.ts writes", () => {
  it("carries the digest and the scrubbed message, never an id, a query or an e-mail", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { onRequestError } = await import("@/instrumentation");
    const ctx = { routerKind: "App Router", routePath: "/(app)/playlists/[id]/page", routeType: "render", revalidateReason: undefined } as const;
    const req = { path: "/x", method: "GET", headers: {} };
    const err = Object.assign(new Error(`open lb-u-${UID}: Spotify 404 on /playlists/${PLAYLIST}?market=from_token for a@b.io`), { digest: "123" });
    await onRequestError(err, req, ctx);
    // lane 71766's maskIds runs first on converge (lb-u-<uid>, <id>), then the scrub (lane 71758).
    expect(metas).toEqual(["123 open lb-u-<uid>: Spotify 404 on /playlists/<id>?[id] for [id]"]);
  });

  it("scrubs before it cuts at 200 characters, so an id split by the cut is not half kept", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { onRequestError } = await import("@/instrumentation");
    const ctx = { routerKind: "App Router", routePath: "/x", routeType: "render", revalidateReason: undefined } as const;
    // "d " + 185 filler characters + " user ", then the uid: the raw cut at 200 keeps its first 7 characters.
    const err = Object.assign(new Error(`${"x".repeat(185)} user ${UID} gone`), { digest: "d" });
    await onRequestError(err, { path: "/x", method: "GET", headers: {} }, ctx);
    expect(metas[0]).not.toContain(UID.slice(0, 6));
    expect(metas[0]).toContain("[id]");
  });
});
