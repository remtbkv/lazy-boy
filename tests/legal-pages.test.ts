// Spotify's Developer Terms (Section V) require a privacy policy shown before sign-up and an
// end-user agreement the user must agree to. /privacy and /terms must be readable by someone
// who has never signed in, and /login must say, before the button is pressed, that connecting
// is agreeing to both.
import { existsSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const APP = path.resolve(__dirname, "../src/app");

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
    expect(privacy).toContain("Privacy Policy");
    expect(privacy).toContain("remtbkv@gmail.com");
    expect(privacy).toContain("five days");
    // Phase 4a: true of what the multi-user build stores and does (CLAUDE.md: change what the app
    // stores, change /privacy).
    const p = privacy.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'");
    for (const s of [
      "the email address on your Spotify account and the name you give",
      "stored encrypted",
      "Your data is not backed up",
      "one day of point-in-time history",
      "your encrypted tokens included",
      "he can technically read your data",
      "It works only with Rem's own data and never reads yours.",
      "Log out signs you out on every browser and stops recording your listening",
      "deletes your data on the fourth day",
      // Lane 09's review: §5.4 steps 3-4 keep the data when the failure may be Spotify's (several
      // people at once) or a lapsed six-month grant, so the page must not promise the deletion.
      "it keeps your data until you sign in again or ask Rem to delete it",
      // The deleted row keeps account_id for five days (deletion.ts markDeleted), so say so; with the
      // uid and dates, and lifecycle_log the uid after (lane 71727 row 2, pending Rem).
      "keeps your Spotify account ID and its own random ID for your account, with when you joined and when the account was deleted, for at most five days",
      "spotify.com/account/apps",
      // Phase 4a's turn: the backup job keeps only Rem's rows (ops/zenbook-backup, RULINGS Oct 15
      // 6:21 PM); /usage shows a friend's diagnostics only in totals by page; the host's Data
      // Cache holds copies under the uid that the deletion job does not reach.
      "those copies hold none of yours, diagnostic logs included",
      "only as totals by page",
      "cached copies of some of what your pages show",
      // Lane 20's review: what the browser files besides timings (error.tsx's js-error rows, the
      // handoff beacon's track id) and the server's own error rows, which carry no uid and the
      // route's template, not the raw path (instrumentation.ts).
      // Main's line (np/followups 9b6192f) says the same in its own words: the browser's error
      // messages, and the handoff record's song IDs (handoffBeaconMeta: `id=`, `pred=`).
      "and error messages), with a random ID for the browser tab",
      "the Spotify IDs of that song and the one before it",
      // Lane 71727 row 1 (pending Rem): deletion and token re-encrypt lines still name the uid.
      "Errors the server runs into are logged by page and message. A few log lines about deleting an account or re-encrypting its sign-in tokens also name your account's random ID",
      // Lane 21: the daily chores expire a departed user's Data Cache entries by their uid's tag
      // for the five days the deleted row is kept (daily-4a.ts, user-cache.ts expireUserCache).
      "Lazy Boy tells Vercel to purge every copy labelled with your ID",
    ]) {
      expect(p, s).toContain(s);
    }
    expect(p).not.toContain("14 days and in"); // the single-user backup sentence is gone

    const terms = renderToStaticMarkup(createElement(Layout, null, createElement(Terms)));
    expect(terms).toContain("Terms of Use");
    // Developer Terms §V item 11's five minimum terms, in Rem's one paragraph (Dec 23, 2026), with
    // the words its review restored (lane 72732), and Spotify's own terms linked after it.
    const t = terms.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");
    for (const s of [
      "Lazy Boy is not made or endorsed by Spotify.",
      // 1. no warranties or representations on Spotify's behalf; implied warranties disclaimed, named
      "Lazy Boy makes no warranties or representations on Spotify's behalf and disclaims all implied warranties about the Spotify Platform, Service and Content, including merchantability, fitness for a particular purpose and non-infringement.",
      // 2 and 3. no modifying or derivative works; no decompiling, reverse-engineering, disassembling or
      // otherwise reducing to source code, to the full extent the law allows
      "You may not modify or create derivative works based on them, or decompile, reverse-engineer, disassemble or otherwise reduce them to source code, to the full extent the law allows.",
      // 4. the developer responsible; no third party, Spotify included, liable
      "Lazy Boy is responsible for Lazy Boy, and no third party, including Spotify, has any liability for it.",
      // 5. Spotify a third-party beneficiary, entitled to enforce directly
      "Spotify is a third-party beneficiary of these terms and may enforce them directly.",
    ]) {
      expect(t, s).toContain(s);
    }
    // The paragraph is exactly these five sentences, then the link, in the same small text.
    expect(terms).toMatch(
      /<p class="text-xs">Lazy Boy is not made or endorsed by Spotify\.[^<]*may enforce them directly\. <a href="https:\/\/www\.spotify\.com\/legal\/end-user-agreement\/">Spotify&#x27;s terms<\/a><\/p>/,
    );
    expect(terms).toContain('<a href="https://www.spotify.com/legal/end-user-agreement/">Spotify&#x27;s terms</a>');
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
    const t = html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");
    expect(t).not.toMatch(/e-mail/i);
    expect(t.match(/email address/g)).toHaveLength(1);
    expect(t.indexOf("email address")).toBe(t.indexOf("email"));
    expect(t).not.toMatch(/name and address|the address/);
  });
});

describe("/privacy says what the code stores and logs", () => {
  const text = async () => {
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    return renderToStaticMarkup(createElement(Privacy)).replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");
  };

  it("names where the data is today", async () => {
    const t = await text();
    expect(t).not.toContain("planned move"); // core is on Turso (db.ts, CLAUDE.md)
    expect(t).toContain("on Turso");
    expect(t).toContain("diagnostic logs are on a computer Rem owns"); // getTelemetryClient: sqld on the Zenbook
  });

  it("names every kind of diagnostic row", async () => {
    const t = await text();
    expect(t).toContain("error messages"); // metrics-client.ts js-error; instrumentation.ts server-error
    expect(t).toContain("how long the page stayed in view"); // visit-ms
    expect(t).toContain("which page of the app you went to next"); // nav-ms
    expect(t).toContain("which part of the app made it"); // api_log.source
    expect(t).toContain("kept 30 days"); // pruneApiLog, pruneClientMetrics
    expect(t).toContain("only that it was private and how long it played"); // handoffBeaconMeta
    // cpu_meter (db.ts meterFlush via budget/request-meter.ts): one row per day, route and uid
    // with its invocations, CPU, wall time and bytes; nothing prunes it, so no 30-day claim.
    expect(t).toContain("how many requests each page and address of the app served for you, the server time they took and how much data they sent");
    expect(t).toContain("kept for as long as you stay connected");
  });

  it("names what the library copy and the history carry", async () => {
    const t = await text();
    expect(t).toContain("when each was added"); // playlist_tracks.added_at, saved_tracks.added_at
    expect(t).toContain("whether each play was a skip"); // plays.skipped
  });

  it("names the browser's IndexedDB copy and the tokens' absence from backups", async () => {
    const t = await text();
    expect(t).toContain("IndexedDB"); // search-cache.ts
    // Phase 4a: the nightly copies keep only Rem's rows (ops/zenbook-backup/backup.py, RULINGS Oct
    // 15 6:21 PM), so a friend's tokens are in none of them.
    expect(t).toContain("those copies hold none of yours");
  });

  it("names where a request's name and email go and how long a declined one stays (lane 71796)", async () => {
    const t = await text();
    // app-db.ts dailySweeps: rejected requests deleted 14 days after created_at.
    expect(t).toContain("If Rem declines your request, it is kept, with your name and email, for up to 14 days after you asked, then deleted");
    // /admin/requests (admin only) shows them; notify.sh's push carries a count only.
    expect(t).toContain("Rem sees your name and email on a page of the app only he can open");
    expect(t).toContain("names no one");
    // mail.mjs (APPROVAL_CHANNEL=email) and approver.mjs's blockNotice name the request.
    expect(t).toContain("each notice carries your name and email to his mailbox");
    // spotify-allowlist.mjs on the Zenbook (ALLOWLIST_MODE robot).
    expect(t).toContain("type your name and email into Spotify's dashboard");
  });

  it("names Phase 2's accounts database, the account ID and the encrypted tokens", async () => {
    const t = await text();
    expect(t).toContain("Your Spotify user ID and account ID"); // users.account_id (identity-read.ts resolveSignIn)
    expect(t).toContain("stored encrypted"); // user_tokens.blob (token-crypto.ts, AES-256-GCM)
    // app-db.ts users, requests, user_tokens, sync_state, events (lane 71727 row 3, pending Rem)
    expect(t).toContain("accounts database (who has an account, your request, your encrypted sign-in tokens, your place in the sync schedule");
    expect(t).not.toContain("timezone and sign-in tokens are in a database"); // the tokens left `lazyboy` for user_tokens
  });

  it("names the join form's per-network code (lane 71760, 71724 F2; pending Rem)", async () => {
    const t = await text();
    // join-client.ts joinClientKey: an HMAC of the network, requests.client_key; invite.mjs --approve, the approver's approval and a decline set it NULL (land 71758).
    expect(t).toContain("a code made from your IP address that cannot be turned back into the IP address");
    expect(t).toContain("the code is deleted when Rem approves or declines the request");
  });

  it("names Phase 3's timezone name beside its offset", async () => {
    const t = await text();
    expect(t).toContain("Your timezone (its name and offset)"); // db.ts user_tz and user_tz_offset (api/sync)
    expect(t).toContain("two cookies holding your timezone"); // timezone-cookie.tsx: tzoffset and tzname
  });

  // docs/FRIENDS.md §9: "Who it is shared with" names exactly what a linked friend sees and does.
  it("says what a linked friend sees and can do, and that nobody is linked until both act", async () => {
    const t = await text();
    expect(t).not.toContain("Who it is shared with No one. Lazy Boy"); // the old unqualified answer
    expect(t).toContain("No one, unless you link with a friend on the Friends page"); // friend_links, linkedFriend
    expect(t).toContain("Nobody is linked until they do this"); // no row by default; redeem + accept
    // Rem, Dec 23: only the playlists a person owns that are public on Spotify (cross.ts ownedPlaylists).
    expect(t).toContain("sees the songs in every playlist you own that is public on Spotify");
    expect(t).toContain("never your Liked Songs, your private playlists, or playlists you only follow or collaborate on");
    expect(t).not.toContain("private ones included");
    // The friend's side is their public playlists, never "your library" (review of cb4cf135, item 6).
    expect(t).not.toContain("compared with the other's library");
    expect(t).not.toContain("compared with your library");
    expect(t).not.toMatch(/friend sees your Liked Songs/);
    expect(t).toContain("as a playlist on their own Spotify account"); // saveFriendDiffAction
    expect(t).toContain("unless you turn on Do not disturb"); // friend_prefs.dnd
    expect(t).toContain("They never see your listening history"); // cross.ts reads no plays
    expect(t).toContain("deletes the songs queued between you"); // app-db removeFriend
    expect(t).toContain("only as a code made from it that cannot be turned back into it"); // friends/code.ts HMAC
    expect(t).toContain("your friend links and the songs queued between you and a friend"); // deletion.ts friendRows
  });
});

describe("/login consent line", () => {
  it("is shown before sign-in, beside the connect button, linking both pages", async () => {
    authMock.mockResolvedValue(null);
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    const text = html.replace(/<[^>]+>/g, "");

    expect(text).toContain(
      "By connecting your Spotify account you agree to the Terms and the Privacy Policy",
    );
    expect(html).toMatch(/<a[^>]*href="\/terms"[^>]*>Terms<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/privacy"[^>]*>Privacy Policy<\/a>/);
    // Inside the same form as the button, so it sits next to it.
    const form = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
    expect(form).toContain("Connect Spotify");
    expect(form).toContain('href="/terms"');
  });
});
