// Lane 71005: regression test for finding 70973-1, landed from lane 70973's fixed-seed test
// (fixed-70973-1.test.ts). decodeEntities in src/lib/spotify/resources.ts now decodes in one pass.
// Finding 70973-1 (lane 70973, seeded property P6 over src/lib/spotify/resources.ts at 822511aa).
// resources.ts:35-36: "Spotify HTML-escapes playlist descriptions (&amp;, &#x27;, …); decode the
// common entities so they read as plain text." decodeEntities (resources.ts:37-45) runs its
// replacements one after another with `&amp;` first, so the `&` it produces starts a second entity
// and an escaped literal entity is decoded twice: a description whose text is "&lt;" arrives as
// "&amp;lt;" and shows as "<". The shrunk cases below are P6's, one per recorded seed
// (seeds 0x70973, 0xc0ffee, 20261215; 2000 cases each, 133/126/101 failing).
//
// Resources over a scripted fetch; nothing reaches Spotify. The api_log writes land in
// tests/setup.ts's throwaway SQLite file.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Resources } from "@/lib/spotify/resources";

function serveDescription(description: string) {
  vi.stubGlobal("fetch", async () =>
    Response.json({ id: "d", name: "n", description, owner: { id: "u" }, images: [], public: false, collaborative: false }),
  );
}
afterEach(() => vi.unstubAllGlobals());

const cases: [string, string, string][] = [
  // [seed it shrank from, what Spotify sends, the plain text the user typed]
  ["0xc0ffee", "&amp;lt;", "&lt;"],
  ["20261215", "&amp;quot;", "&quot;"],
  ["0x70973", "&amp;#39;", "&#39;"],
];

describe("70973-1: an escaped literal entity in a playlist description is decoded once", () => {
  it.each(cases)("seed %s: %j reads as %j", async (_seed, sent, plain) => {
    serveDescription(sent);
    const got = (await new Resources("tok").playlist("d")).description;
    console.log(`[70973-1] sent=${JSON.stringify(sent)} got=${JSON.stringify(got)} want=${JSON.stringify(plain)}`);
    expect(got).toBe(plain);
  });

  it("control: the single entities still decode (&amp; → &, &#x27; → ', &lt;3 → <3)", async () => {
    serveDescription("Tom &amp; Jerry&#x27;s &lt;3 &#x2F; mix");
    expect((await new Resources("tok").playlist("d")).description).toBe("Tom & Jerry's <3 / mix");
  });

  // Lane 71005: the one-pass decoder keeps the chained one's entity set and case rules.
  it("control: the entity set is unchanged (&#039; &#X27; &#X2f; decode, &AMP; &LT; stay)", async () => {
    serveDescription("a&#039;b&#X27;c&#X2f;d&gt;e&quot;f &AMP; &LT;");
    expect((await new Resources("tok").playlist("d")).description).toBe("a'b'c/d>e\"f &AMP; &LT;");
  });
});
