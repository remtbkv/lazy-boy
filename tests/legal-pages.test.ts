// Spotify's Developer Terms (Section V) require a privacy policy shown before sign-up and an
// end-user agreement the user must agree to. /privacy and /terms must be readable by someone
// who has never signed in, and /login must say, before the button is pressed, that connecting
// is agreeing to both.
import { existsSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, html as escaped, re, unescape } from "./copy-text";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const APP = path.resolve(__dirname, "../src/app");

// The lines with links in them, as a person reads them.
const EMAIL = "remtbkv@gmail.com";
const KEPT_WHILE_CONNECTED = copy("LG36", { logOut: copy("LG3") });
const DISCONNECTING = copy("LG38", { disconnect: copy("LG4"), page: "/disconnect", apps: "spotify.com/account/apps", email: EMAIL });
const SPOTIFY_TERMS = copy("LG53", { spotifyTerms: copy("LG5") });

beforeEach(() => {
  authMock.mockReset();
});

describe("/privacy and /terms", () => {
  it("live outside the (app) group, whose layout redirects anyone without a session", () => {
    expect(existsSync(path.join(APP, "(legal)/privacy/page.tsx"))).toBe(true);
    expect(existsSync(path.join(APP, "(legal)/terms/page.tsx"))).toBe(true);
    expect(existsSync(path.join(APP, "(app)/privacy"))).toBe(false);
    expect(existsSync(path.join(APP, "(app)/terms"))).toBe(false);
  });

  it("render with no session and never ask for one", async () => {
    authMock.mockImplementation(() => {
      throw new Error("a legal page called auth()");
    });
    const { default: Layout } = await import("@/app/(legal)/layout");
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const { default: Terms } = await import("@/app/(legal)/terms/page");

    const privacy = renderToStaticMarkup(createElement(Layout, null, createElement(Privacy)));
    expect(privacy).toContain(escaped(copy("LG2")));
    expect(privacy).toContain(EMAIL);
    // Phase 4a: true of what the multi-user build stores and does (CLAUDE.md: change what the app
    // stores, change /privacy).
    const p = privacy.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape);
    for (const s of [
      copy("LG9"), // the email address and the name a request gives
      copy("LG14"), // the sign-in tokens, stored encrypted
      copy("LG25"), // Turso's one day of point-in-time history, the encrypted tokens included
      copy("LG30"), // the AI assistant: Rem's own data only
      // Lane 09's review: §5.4 steps 3-4 keep the data when the failure may be Spotify's (several
      // people at once) or a lapsed six-month grant, so the page must not promise the deletion.
      KEPT_WHILE_CONNECTED,
      // The deleted row keeps account_id for five days (deletion.ts markDeleted), so say so; with the
      // uid and dates, and lifecycle_log the uid after (lane 71727 row 2, pending Rem).
      DISCONNECTING,
      // Phase 4a's turn: the backup job keeps only Rem's rows (ops/zenbook-backup, RULINGS Oct 15
      // 6:21 PM); /usage shows a friend's diagnostics only in totals by page; the host's Data
      // Cache holds copies under the uid that the deletion job does not reach.
      copy("LG28"),
      copy("LG29"), // and that Rem can technically read the data
      // Lane 21: the daily chores expire a departed user's Data Cache entries by their uid's tag
      // for the five days the deleted row is kept (daily-4a.ts, user-cache.ts expireUserCache).
      copy("LG24"),
      // Lane 20's review: what the browser files besides timings (error.tsx's js-error rows, the
      // handoff beacon's track id) and the server's own error rows, which carry no uid and the
      // route's template, not the raw path (instrumentation.ts).
      // Main's line (np/followups 9b6192f) says the same in its own words: the browser's error
      // messages, and the handoff record's song IDs (handoffBeaconMeta: `id=`, `pred=`).
      // Lane 71727 row 1 (pending Rem): deletion and token re-encrypt lines still name the uid.
      copy("LG17"),
    ]) {
      expect(p, s).toContain(s);
    }
    expect(p).not.toContain("14 days and in"); // the single-user backup sentence is gone

    const terms = renderToStaticMarkup(createElement(Layout, null, createElement(Terms)));
    expect(terms).toContain(escaped(copy("LG1")));
    // Developer Terms §V item 11's five minimum terms, in Rem's one paragraph (Dec 23, 2026), with
    // the words its review restored (lane 72732), and Spotify's own terms linked after it.
    const t = terms.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape).replace(/\s+/g, " ");
    // The line holds the five: 1. no warranties or representations on Spotify's behalf, implied ones
    // disclaimed, named; 2 and 3. no modifying or derivative works, no decompiling, reverse-engineering,
    // disassembling or otherwise reducing to source code, to the full extent the law allows; 4. the
    // developer responsible, no third party, Spotify included, liable; 5. Spotify a third-party
    // beneficiary, entitled to enforce directly.
    expect(t).toContain(SPOTIFY_TERMS);
    // The paragraph is that line alone, then the link, in the same small text.
    const small = /<p class="text-xs">([\s\S]*?)<\/p>/.exec(terms)![1];
    expect(small.replace(/<[^>]+>/g, "")).toBe(escaped(SPOTIFY_TERMS));
    expect(terms).toContain(`<a href="https://www.spotify.com/legal/end-user-agreement/">${escaped(copy("LG5"))}</a>`);
    expect(authMock).not.toHaveBeenCalled();
  });
});

// /privacy has to be true of the code (Developer Terms §V). Each line below names the code path
// the page discloses (review 0158 finding 4: browser errors went unsaid, and the page still had
// the database moving to Turso after it moved on 2026-10-16).
// Rem's review (Dec 23, 2026): every bullet starts with a capital letter; "email address" at its first
// use, "email" after, never "e-mail" or the email as "address" alone.
describe("/privacy's bullets and email wording (lane 72724)", () => {
  it("capitalizes every bullet and says email", async () => {
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const html = renderToStaticMarkup(createElement(Privacy));
    const items = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").trim());
    expect(items.length).toBeGreaterThan(10);
    for (const li of items) expect(li[0], li.slice(0, 40)).toMatch(/[A-Z]/);
    const t = html.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape).replace(/\s+/g, " ");
    expect(t).not.toMatch(/e-mail/i);
    if (t.includes("email address")) expect(t.lastIndexOf("email address")).toBe(t.indexOf("email"));
    expect(t).not.toMatch(/name and address|the address/);
  });
});

describe("/privacy says what the code stores and logs", () => {
  const text = async () => {
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    return renderToStaticMarkup(createElement(Privacy)).replace(/<[^>]+>/g, "").replace(ESCAPED, unescape).replace(/\s+/g, " ");
  };

  it("names where the data is today", async () => {
    const t = await text();
    expect(t).not.toContain("planned move"); // core is on Turso (db.ts, CLAUDE.md)
    expect(t).toContain(copy("LG25"));
    expect(t).toContain(copy("LG26")); // getTelemetryClient: sqld on the Zenbook
  });

  it("names every kind of diagnostic row", async () => {
    const t = await text();
    // metrics-client.ts js-error, instrumentation.ts server-error, visit-ms, nav-ms, api_log.source,
    // pruneApiLog and pruneClientMetrics' 30 days, handoffBeaconMeta's private session; and cpu_meter
    // (db.ts meterFlush via budget/request-meter.ts): one row per day, route and uid with its
    // invocations, CPU, wall time and bytes; nothing prunes it, so no 30-day claim.
    expect(t).toContain(copy("LG17"));
  });

  it("names what the library copy and the history carry", async () => {
    const t = await text();
    expect(t).toContain(copy("LG12")); // playlist_tracks.added_at, saved_tracks.added_at
    expect(t).toContain(copy("LG11")); // plays.skipped
  });

  it("names the browser's IndexedDB copy and the tokens' absence from backups", async () => {
    const t = await text();
    expect(t).toContain(copy("LG22")); // search-cache.ts
    // Phase 4a: the nightly copies keep only Rem's rows (ops/zenbook-backup/backup.py, RULINGS Oct
    // 15 6:21 PM), so a friend's tokens are in none of them.
    expect(t).toContain(copy("LG28"));
  });

  it("names where a request's name and email go, how long a declined one stays (lane 71796), and the join form's per-network code (lane 71760, 71724 F2; pending Rem)", async () => {
    const t = await text();
    // app-db.ts dailySweeps: rejected requests deleted 14 days after created_at. /admin/requests (admin
    // only) shows them; notify.sh's push carries a count only. mail.mjs (APPROVAL_CHANNEL=email) and
    // approver.mjs's blockNotice name the request. spotify-allowlist.mjs on the Zenbook (ALLOWLIST_MODE
    // robot). join-client.ts joinClientKey: an HMAC of the network, requests.client_key; invite.mjs
    // --approve, the approver's approval and a decline set it NULL (land 71758).
    expect(t).toContain(copy("LG9"));
  });

  it("names Phase 2's accounts database, the account ID and the encrypted tokens", async () => {
    const t = await text();
    expect(t).toContain(copy("LG10")); // users.account_id (identity-read.ts resolveSignIn)
    expect(t).toContain(copy("LG14")); // user_tokens.blob (token-crypto.ts, AES-256-GCM)
    // app-db.ts users, requests, user_tokens, sync_state, events (lane 71727 row 3, pending Rem)
    expect(t).toContain(copy("LG25"));
    expect(t).not.toContain("timezone and sign-in tokens are in a database"); // the tokens left `lazyboy` for user_tokens
  });

  it("names Phase 3's timezone name beside its offset", async () => {
    const t = await text();
    expect(t).toContain(copy("LG15")); // db.ts user_tz and user_tz_offset (api/sync)
    expect(t).toContain(copy("LG22")); // timezone-cookie.tsx: tzoffset and tzname
  });

  // docs/FRIENDS.md §9: "Who it is shared with" names exactly what a linked friend sees and does.
  it("says what a linked friend sees and can do, and that nobody is linked until both act", async () => {
    const t = await text();
    expect(t).toContain(copy("LG31") + copy("LG32")); // friend_links, linkedFriend; no row by default, redeem + accept
    // Rem, Dec 23: only the playlists a person owns that are public on Spotify (cross.ts ownedPlaylists).
    // saveFriendDiffAction, friend_prefs.dnd, cross.ts reads no plays, app-db removeFriend.
    expect(t).toContain(copy("LG33"));
    expect(t).not.toContain("private ones included");
    // The friend's side is their public playlists, never "your library" (review of cb4cf135, item 6).
    expect(t).not.toContain("with the other's library");
    expect(t).not.toContain("compared with your library");
    expect(t).not.toMatch(/friend sees your Liked Songs/);
    expect(t).toContain(copy("LG16")); // friends/code.ts HMAC
    expect(t).toContain(DISCONNECTING); // deletion.ts friendRows
  });
});

describe("/login consent line", () => {
  it("is shown before sign-in, beside the connect button, linking both pages", async () => {
    authMock.mockResolvedValue(null);
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    const text = html.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape);

    expect(text).toContain(
      copy("AU3", { terms: copy("AU4"), privacy: copy("AU5") }),
    );
    expect(html).toMatch(new RegExp(String.raw`<a[^>]*href="/terms"[^>]*>${re(escaped(copy("AU4")))}</a>`));
    expect(html).toMatch(new RegExp(String.raw`<a[^>]*href="/privacy"[^>]*>${re(escaped(copy("AU5")))}</a>`));
    // Inside the same form as the button, so it sits next to it.
    const form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
    expect(form).toContain(escaped(copy("AU2")));
    expect(form).toContain('href="/terms"');
  });
});
