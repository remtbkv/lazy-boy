import type { Metadata } from "next";
import Link from "next/link";
import { TERMS_DATE } from "@/lib/terms";

export const metadata: Metadata = { title: "Privacy Policy · Lazy Boy" };

// Every statement here must be true of the code as it runs today (Spotify Developer Terms,
// Section V: "a complete and accurate disclosure"). Change the code, change this page, and move
// TERMS_VERSION (src/lib/terms.ts) so the next person to join accepts the new text.
export default function PrivacyPage() {
  return (
    <>
      <h1>Privacy Policy</h1>
      <p>Last updated {TERMS_DATE}.</p>
      <p>
        Lazy Boy is a free, non-commercial app that Rem Turatbekov runs for himself and up to five
        friends. This page says what it does with your data. Lazy Boy collects and uses your data
        only as this policy describes, and asking to join or connecting your Spotify account means
        you agree to it and to the <Link href="/terms">Terms of Use</Link>. Rem, not Spotify, is
        responsible for what Lazy Boy does with your data, under this policy.
      </p>

      <h2>What it collects</h2>
      <ul>
        <li>
          when you ask to join: the e-mail address on your Spotify account and the name you give
          (or a placeholder). Rem uses the address to add you in Spotify&apos;s dashboard, which an
          app like this needs before it may serve you, and to tell you about your account. Rem sees
          your name and address on a page of the app only he can open; the phone notification that
          tells him someone asked names no one. If Rem has approvals sent to him by e-mail instead,
          each notice carries your name and address to his mailbox. A computer Rem owns may type
          your name and address into Spotify&apos;s dashboard for him. If Rem declines your request,
          it is kept, with your name and address, for up to 14 days after you asked, then deleted.
          While your request waits for Rem, it also keeps a code made from your IP address that cannot be
          turned back into the address, so that each network can have only one request waiting; the
          code is deleted when Rem approves or declines the request;
        </li>
        <li>your Spotify user ID and account ID, and a random ID Lazy Boy gives your account;</li>
        <li>
          your listening history: each song you play, when it ended, and the playlist or album it
          played from, read from Spotify every couple of minutes, including while the app is
          closed; and what the app works out from it: whether each play was a skip (you heard
          less than 40% of the song) and your listening totals;
        </li>
        <li>
          a copy of your playlists (names, covers, their owners&apos; Spotify IDs, whether each is
          public or collaborative on Spotify, songs, their order and when each was added) and your Liked Songs (and
          when each was added);
        </li>
        <li>song details: title, artist, album, cover-art link and length;</li>
        <li>
          the sign-in tokens Spotify issues, stored encrypted, so the app can act for you without
          asking you to sign in again every hour;
        </li>
        <li>your timezone (its name and offset), so your days start at your midnight;</li>
        <li>
          if you use Friends: the name you type for a friend to see; a friend code you make, kept
          only as a code made from it that cannot be turned back into it, which stops working after
          24 hours and is deleted within 2 days of being made; each link between you and a friend
          (which of you asked, when, a four-digit number for checking who asked, and when each of
          you last compared with the other&apos;s public playlists); your Do not disturb choice; how many
          times your friends compared with your public playlists today, and when a friend&apos;s
          comparison last found your library not scanned recently enough to be shown (both kept
          until the next day); and each song queued between you
          and a friend (its Spotify link, title and artist, who sent it to whom, when, and whether
          it reached the queue), kept until 7 days after it reached the queue or was not delivered,
          and its link, title and artist deleted at once if you unlink (who sent one to whom, and
          when, stay a day, so the sending limits still count it);
        </li>
        <li>
          diagnostic logs, tagged with your account&apos;s random ID and kept 30 days: each call
          the app makes to Spotify (time, address, result and which part of the app made it); what
          your browser reports about each page of the app you open (load timings, how long the
          page stayed in view, which page of the app you went to next, and error messages), with a
          random ID for the browser tab; how long a song change took to show; and, when a song
          ends while Home is open, the Spotify IDs of that song and the one before it, when it
          ended, how long it played, how far into it Home saw it get and how Home judged it; for a
          song played in a private session, only that it was private and how long it played.
          Errors the server runs into are logged by page and message. A few log lines about
          deleting an account or re-encrypting its sign-in tokens also name your account&apos;s
          random ID; Vercel&apos;s log holds them.
          Per day, how many requests each page and address of the app served for you, the server
          time they took and how much data they sent are logged too, tagged with your
          account&apos;s random ID and kept for as long as you stay connected. Per day, how many
          rows of your database the database service read and wrote, tagged with your
          account&apos;s random ID and kept for as long as you stay connected.
        </li>
      </ul>
      <p>
        Spotify also passes along your display name, profile picture and, if it provides one, your
        email address. They are kept in your sign-in cookie to show your name and picture; the
        database does not keep them.
      </p>

      <h2>Why</h2>
      <p>
        Only to run the app for you: to show your history, listening time and library back to
        you, to search them, and to do what you ask (merge, clean or compare playlists, queue or
        play songs). Each person sees only their own data, apart from what a friend they linked
        with sees (below, under Who it is shared with).
      </p>

      <h2>Cookies and browser storage</h2>
      <p>
        Lazy Boy sets a sign-in cookie that keeps you signed in for up to 30 days, short-lived
        cookies used during the Spotify sign-in and while your request to join is waiting, and two
        cookies holding your timezone. It also keeps caches in your browser so pages and search
        open faster: small ones in local and session storage, and a copy of your library and
        listening history in IndexedDB; logging out clears them. There are no ads, analytics or
        tracking cookies, and Lazy Boy lets no one else place cookies in your browser. Album art
        loads directly from Spotify&apos;s servers. Your browser&apos;s settings let you see,
        delete or block cookies and site data; Lazy Boy needs its sign-in cookies, so deleting
        them signs you out and blocking them stops you signing in.
      </p>

      <h2>Where it is kept</h2>
      <ul>
        <li>
          The app runs on Vercel, which sees each request (including your IP address) as any web
          host does. Vercel also keeps cached copies of some of what your pages show, labelled
          with your account&apos;s random ID, so pages open faster, and its logs hold the errors
          and warnings the server prints. Within about a day of your account&apos;s deletion, and
          at each daily run until the deletion record goes (about four days), Lazy Boy tells
          Vercel to purge every copy labelled with your ID.
        </li>
        <li>
          Your history, library and timezone are kept in a database of your own on Turso, a hosted
          database in AWS&apos;s US East region. Lazy Boy&apos;s accounts database (who has an
          account, your request, your encrypted sign-in tokens, your place in the sync schedule,
          and dated notes about your account, tagged with its random ID, such as when your Spotify
          access stopped working or a safety check caught one person&apos;s data headed to another;
          and your friend links, codes, Do not disturb choice, today&apos;s count of comparisons
          and the songs queued between friends)
          is on Turso too. Turso keeps
          one day of point-in-time history of each database, so for up to a day after any change,
          including a deletion, the earlier version still exists there, your encrypted tokens
          included.
        </li>
        <li>
          The diagnostic logs are on a computer Rem owns, at his home, reached over Tailscale&apos;s
          network.
        </li>
        <li>
          When Rem&apos;s home computer runs Lazy Boy&apos;s background sync, your listening
          history and library pass through its memory on their way from Spotify to your database,
          together with your current Spotify access token, which lasts an hour, and a database key
          that expires after two hours. It saves no copy of them, and it never holds your refresh
          token or the key that encrypts your tokens.
        </li>
        <li>
          Your data is not backed up. Rem&apos;s own data is copied nightly to that computer and to his
          Microsoft OneDrive; those copies hold none of yours, diagnostic logs included.
        </li>
        <li>
          Rem runs Lazy Boy and holds its credentials, so he can technically read your data. The app
          shows nobody anyone else&apos;s listening; Rem&apos;s admin page shows your diagnostic numbers
          only as totals by page.
        </li>
        <li>
          Rem uses an AI assistant (Anthropic&apos;s Claude) to maintain the app. It works only
          with Rem&apos;s own data and never reads yours.
        </li>
      </ul>

      <h2>Who it is shared with</h2>
      <p>
        No one, unless you link with a friend on the Friends page. Linking takes both of you: one
        makes a code, the other enters it, and the one who made the code accepts. Nobody is linked
        until they do this.
      </p>
      <p>
        A linked friend sees the songs in every playlist you own that is public on Spotify (each
        song&apos;s title, artist, album and cover-art link), with those playlists&apos; names and
        song counts; never your Liked Songs, your private playlists, or playlists you only follow or
        collaborate on. A playlist you make private stops being shown once Lazy Boy next reads your
        list of playlists, which each scan of your library does first: when no scan of your
        library has ended without an error in the last 6 hours (one cut short to finish later
        counts), your friends are shown none of your playlists. They can compare
        these with their own and save the
        songs either of you has, or both have, as a playlist on their own Spotify account; that
        playlist is theirs, and stays on their account after you unlink or leave. They can add
        songs to your Spotify queue unless you turn on Do not disturb: Lazy Boy adds each one with
        your sign-in token, at once or the next time it sees you playing something, and you see
        every song sent to you. They learn whether a song they sent reached you only when it did
        not, and why (Do not disturb, an account without Spotify Premium, or nothing played on
        your Spotify for 7 days). They never see your listening history, your e-mail address, your
        Spotify ID or your sign-in tokens. You see the name they typed and when they last compared
        with your public playlists. Either of you can unlink at any time, and that ends the sharing at once
        and deletes the songs queued between you.
      </p>
      <p>
        Lazy Boy shows no ads, sells nothing, passes nothing to advertisers or data brokers, and
        never uses your Spotify data to train an AI model. The services listed above hold or carry
        it only to run the app.
      </p>

      <h2>How long it is kept</h2>
      <p>
        For as long as you stay connected; your history builds up over that time. <strong>Log out</strong>{" "}
        signs you out on every browser and stops recording your listening; what is already there
        stays, and signing in again resumes (songs played in between come back only as far as
        Spotify&apos;s last 50). If you disconnect, everything Lazy Boy holds about you is deleted
        within five days. If you remove Lazy Boy at Spotify without disconnecting, Lazy Boy notices
        within about an hour and deletes your data on the fourth day, unless you sign in again
        first. When Lazy Boy cannot tell a removal from a fault (several people&apos;s access
        stopping at once, or a sign-in about six months old, which Spotify can let lapse), it
        keeps your data until you sign in again or ask Rem to delete it.
      </p>

      <h2>Disconnecting and deletion</h2>
      <p>
        Signed in, choose <strong>Disconnect</strong> (at <Link href="/disconnect">/disconnect</Link>):
        download your history first if you want a copy, then confirm. Your database, your encrypted
        tokens, your request, your friend links and the songs queued between you and a friend, and
        your diagnostic logs are deleted, most of it at once and all of it within five days (a
        playlist a friend saved from comparing with you is on their Spotify account, and stays); Lazy Boy keeps your Spotify account ID and its own random ID for your
        account, with when you joined and when the account was deleted, for at most five days, so
        a later sign-in can be told. After that it keeps only the random ID, with no link to you,
        on a record of the deletion, so a restored backup cannot bring the account back.
        Then remove Lazy Boy at{" "}
        <a href="https://www.spotify.com/account/apps/">spotify.com/account/apps</a> (Manage apps,
        then Remove access): the app cannot do that for you. If you can no longer sign in, email Rem
        at <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a> and he deletes it the same way.
      </p>

      <h2>Children</h2>
      <p>
        Lazy Boy is not for children under 13. If Rem learns an account belongs to a child under
        13, he disconnects it and deletes its data.
      </p>

      <h2>Contact and changes</h2>
      <p>
        Questions about your data go to <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a>.
        If this policy changes, the date at the top changes with it. Spotify is a third-party
        beneficiary of this policy.
      </p>
    </>
  );
}
