import Link from "next/link";
import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { SEATS, type RequestState } from "@/lib/app-db";

const ERRORS: Record<string, string> = {
  closed: "Lazy Boy isn't taking requests right now.",
  terms: "Tick the box to accept the Privacy Policy and Terms first.",
  email: "That doesn't look like an e-mail address.",
  name: "That name is too long.",
  busy: "Too many requests just now. Try again in an hour.",
  waiting: "Too many requests are waiting for Rem just now. Try again in a few days.",
  full: "Lazy Boy is full: Spotify lets it have six people, Rem included.",
  link: "That link has expired or was already used. If you've connected before, sign in. Otherwise ask Rem for a new one.",
  unavailable: "Something went wrong on our side. Try again in a minute.",
};

/** Spotify's 403 on an approved request (lane 71775): the approval comes only after the approver put
 *  the typed address on Spotify's User Management list, so a refusal now means the account signing
 *  in uses another address. */
export const EMAIL_MISMATCH = "The e-mail you typed doesn't match your Spotify account.";

// `spotify`: Spotify's 403 at sign-in for a browser holding a request cookie (auth.ts
// signInDecision), worded by where that request stands. A cookie whose request is gone gets
// /login's no-request line, above the form.
function spotifyRefusal(state: RequestState): string {
  if (state === "pending") return "Rem hasn't let you in yet. This page shows Connect Spotify once he has.";
  if (state === null) return "Lazy Boy is invite-only, and Spotify doesn't know this account yet. Ask to join first.";
  return `${EMAIL_MISMATCH} Connect the Spotify account that uses the address you gave, or ask again below with the one your Spotify account uses.`;
}

// The request form: /join without a request, and under an approved request Spotify refused (a
// second request with the right address; the first holds its place until its 14 days run out).
function RequestForm() {
  return (
    <form method="post" action="/api/join" className="space-y-3 text-left">
      <label className="block text-sm">
        Your Spotify e-mail
        <input
          name="email"
          type="email"
          required
          maxLength={254}
          aria-describedby="join-email-help"
          className="mt-1 w-full rounded-md border px-3 py-2"
        />
        <span id="join-email-help" className="mt-1 block text-xs text-muted-foreground">
          The one you log in to Spotify with. Not sure? Check spotify.com/account.
        </span>
      </label>
      <label className="block text-sm">
        Your name (optional)
        <input name="name" maxLength={80} aria-describedby="join-name-help" className="mt-1 w-full rounded-md border px-3 py-2" />
        <span id="join-name-help" className="mt-1 block text-xs text-muted-foreground">
          So Rem knows who&apos;s asking.
        </span>
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input name="agree" type="checkbox" required className="mt-1" />
        <span className="[&_a]:underline [&_a]:underline-offset-4">
          I have read and accept the <Link href="/privacy">Privacy Policy</Link> and the <Link href="/terms">Terms</Link>.
        </span>
      </label>
      <Button type="submit" size="lg" className="w-full font-medium">
        Ask to join
      </Button>
    </form>
  );
}

function Consent() {
  return (
    <p className="mt-3 text-xs text-muted-foreground [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4">
      By connecting your Spotify account you agree to the <Link href="/terms">Terms</Link> and the{" "}
      <Link href="/privacy">Privacy Policy</Link>. Rem, not Spotify, is responsible for what Lazy Boy does
      with your Spotify data, under that policy.
    </p>
  );
}

// PLAN.md §12.6, as the rulings change it (Oct 15: kept while connected, no idle pause, no
// twelve-month deletion; Log out and Disconnect; friends are not backed up).
function WhatYouGet() {
  return (
    <div className="space-y-3 text-left text-sm text-muted-foreground [&_strong]:text-foreground">
      <p>
        <strong>What works:</strong> your own listening history and day view, search over your library and history,
        cleaning and merging playlists, the all-time card, and your Liked Songs mirrored.
      </p>
      <p>
        <strong>What needs your own Spotify Premium:</strong> starting playback, queueing, resuming and playing from a
        playlist.
      </p>
      <p>
        <strong>Where your history starts:</strong> the first sync stores your last 50 plays; nothing earlier comes in.
        The first library scan takes a minute or two, so the day strip and the all-time card start nearly empty.
      </p>
      <p>
        <strong>What can be lost:</strong> Lazy Boy reads what you play every couple of minutes, even with the app
        closed. If that stops (you log out, Spotify&apos;s permission lapses, a long outage), only your last 50 plays
        can be fetched afterwards; anything older is gone unless you export it from Spotify.
      </p>
      <p>
        <strong>Your data:</strong> kept while you stay connected. Log out stops the recording; Disconnect deletes
        everything within five days. Your data is not backed up. Rem runs the servers and can technically read it.
      </p>
      <p>
        <strong>Six people in all</strong>, Rem included: that is Spotify&apos;s limit for an app like this.
      </p>
    </div>
  );
}

export function JoinView({
  state,
  email,
  error,
  closed = false,
  held = null,
}: {
  state: RequestState;
  /** The address the cookie's own request asked with (page.tsx); shown on the waiting and approved screens. */
  email?: string;
  error?: string;
  closed?: boolean;
  held?: number | null;
}) {
  const failed =
    closed && state === null ? ERRORS.closed : error === "spotify" ? spotifyRefusal(state) : error ? (ERRORS[error] ?? null) : null;
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      {/* A friend's sign-in starts here: this browser forgets every user's stored data first, as /login
          does (lane 71737 F3), so a shared browser does not keep the last person's library and history. */}
      <ClearUserStorage />
      <div className="w-full max-w-md space-y-6 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">Join Lazy Boy</h1>
        {failed && (
          <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
            {failed}
          </p>
        )}
        {state === "pending" && (
          <div className="space-y-3 text-sm">
            <p>
              <strong className="font-semibold">You&apos;re on the list.</strong> Rem approves each person himself, so give
              it a day or two. Come back to this page on this device: it shows Connect Spotify once you&apos;re in.
              You can close it now.
            </p>
            {email && (
              <p className="text-muted-foreground">
                You asked with <span className="break-all text-foreground">{email}</span>. Wrong address? Tell Rem and
                he&apos;ll clear it so you can ask again.
              </p>
            )}
          </div>
        )}
        {state === "approved" && (
          <form action={login}>
            <p className="mb-4 text-sm">
              <strong className="font-semibold">You&apos;re in.</strong>{" "}
              {email ? (
                <>
                  Connect the Spotify account that uses <span className="break-all">{email}</span>.
                </>
              ) : (
                "Connect the Spotify account with the e-mail you gave."
              )}
            </p>
            <Button type="submit" size="lg" className="w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85">
              Connect Spotify
            </Button>
            <Consent />
          </form>
        )}
        {state === "approved" && error === "spotify" && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Ask again with the e-mail your Spotify account uses:</p>
            <RequestForm />
          </div>
        )}
        {state === "claimed" && (
          <p className="text-sm">
            Your account is connected. <Link href="/login">Sign in</Link>.
          </p>
        )}
        {state === null && !closed && (
          <>
            <p className="text-sm text-muted-foreground">
              Lazy Boy keeps your Spotify listening history and tidies your playlists. It&apos;s Rem&apos;s app, with
              room for five friends.
            </p>
            {/* The form before the detail, so a phone screen opens on it (lane 71715 §1.2). */}
            <RequestForm />
            {held !== null && (
              <p className="text-sm font-medium">
                {held} of {SEATS} spots taken
              </p>
            )}
            <WhatYouGet />
          </>
        )}
      </div>
    </main>
  );
}
