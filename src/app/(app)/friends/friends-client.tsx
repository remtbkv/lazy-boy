"use client";
// The Friends page's body (docs/FRIENDS.md): plain text in reading order, ruled rows as on the
// other pages. Every change goes through a server action and then router.refresh(), so the server's
// view is the only state about the pairs.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { FriendLinkView, FriendsView } from "@/lib/app-db";
import type { FriendDiff, FriendList, FriendPlaylists } from "@/lib/friends/cross";
import { settleAction } from "@/lib/home-recovery";
import {
  answerFriendAction,
  compareLibrariesAction,
  comparePlaylistsAction,
  createFriendCodeAction,
  friendPlaylistsAction,
  redeemFriendCodeAction,
  removeFriendAction,
  saveFriendDiffAction,
  setDoNotDisturbAction,
} from "./actions";

const FIELD = "mt-[5px] block h-10 w-full max-w-sm rounded-lg border border-border bg-[#0f0f12] px-3 text-sm text-foreground";
const SECTION = "mt-10 max-w-2xl";
const H2 = "text-lg font-medium";
const MUTED = "text-sm leading-relaxed text-muted-foreground";

/** What linking shares, shown on every screen where someone agrees to it (FRIENDS.md §2). */
export const DISCLOSURE =
  "A linked friend sees the songs in every playlist you own that is public on Spotify, with those playlists' names and song counts, and can add songs to your Spotify queue unless you turn on Do not disturb. They never see your Liked Songs, your private playlists, playlists you only follow or collaborate on, or your listening history. Either of you can unlink at any time.";

/** A request made to me: I accept by typing the number my friend read out to me. */
function AcceptRow({
  link: l,
  busy,
  on,
  act,
}: {
  link: FriendLinkView;
  busy: boolean;
  on: boolean;
  act: (fn: () => ReturnType<typeof answerFriendAction>) => void;
}) {
  const [num, setNum] = useState("");
  return (
    <li className="py-4">
      <p className="text-[15px] sm:text-[0.9375rem]">{l.otherName} wants to link. Type the four-digit number they read out to you.</p>
      <Disclosure />
      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          act(() => answerFriendAction(l.other, num));
        }}
      >
        <label className="text-sm">
          Number
          <input
            value={num}
            onChange={(e) => setNum(e.target.value.replace(/\D/g, "").slice(0, 4))}
            inputMode="numeric"
            autoComplete="off"
            className={`${FIELD} w-28`}
          />
        </label>
        <Button type="submit" size="sm" disabled={busy || !on || num.length !== 4}>
          Accept
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => act(() => answerFriendAction(l.other, null))}>
          Decline
        </Button>
      </form>
    </li>
  );
}

function Disclosure() {
  return (
    <p className={`mt-3 ${MUTED}`}>
      {DISCLOSURE}{" "}
      <Link href="/privacy" className="underline underline-offset-4">
        Privacy
      </Link>
    </p>
  );
}

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const NOT_DELIVERED: Record<string, (name: string) => string> = {
  dnd: (n) => `Not delivered: ${n} isn't taking songs right now`,
  premium: (n) => `Not delivered: ${n}'s Spotify account can't take songs from apps (Spotify Premium is needed)`,
  expired: (n) => `Not delivered: ${n} didn't open Spotify within 7 days`,
};

const RECEIVED: Record<string, string> = {
  held: "Waiting until you play something on Spotify",
  sending: "Being added to your queue",
  delivered: "Added to your queue",
  refused: "Not added: your Spotify account can't take songs from apps",
};

export function FriendsClient({ view, on, linking }: { view: FriendsView; on: boolean; linking: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  /** Run an action; on success refresh the server's view. */
  function act<T extends { ok: boolean; error?: string }>(fn: () => Promise<T>, onOk?: (r: T) => void) {
    setError(null);
    start(async () => {
      const r = await settleAction(fn());
      if (!r.ok) {
        setError(r.error ?? "Something went wrong.");
        return;
      }
      onOk?.(r as T);
      router.refresh();
    });
  }

  const nameOf = new Map(view.links.map((l) => [l.other, l.otherName]));
  const linked = view.links.filter((l) => l.state === "linked");
  const requests = view.links.filter((l) => l.state === "pending");

  return (
    <div>
      <p className={`mt-4 max-w-2xl ${MUTED}`}>
        Link with a friend who also uses Lazy Boy to compare your library with their public playlists, and to queue songs for each other.
      </p>
      {error ? (
        <p role="alert" className="mt-4 max-w-2xl text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {!on ? <p className={`mt-6 ${MUTED}`}>Friends are off right now.</p> : null}

      {linked.length > 0 ? (
        <section className={SECTION} aria-labelledby="h-linked">
          <h2 id="h-linked" className={H2}>
            Your friends
          </h2>
          <ul className="mt-3 divide-y divide-border/60 border-t border-border/60">
            {linked.map((l) => (
              <FriendRow key={l.other} link={l} busy={pending} linking={on && linking} onUnlink={() => act(() => removeFriendAction(l.other))} />
            ))}
          </ul>
        </section>
      ) : null}

      {requests.length > 0 ? (
        <section className={SECTION} aria-labelledby="h-requests">
          <h2 id="h-requests" className={H2}>
            Requests
          </h2>
          <ul className="mt-3 divide-y divide-border/60 border-t border-border/60">
            {requests.map((l) =>
              l.askedByMe ? (
                <li key={l.other} className="py-4">
                  <p className="text-[15px] sm:text-[0.9375rem]">
                    Waiting for {l.otherName} to accept. Tell {l.otherName} the number {l.checkNo}.
                  </p>
                  <Button variant="ghost" size="sm" className="mt-2" disabled={pending} onClick={() => act(() => removeFriendAction(l.other))}>
                    Cancel request
                  </Button>
                </li>
              ) : (
                <AcceptRow key={l.other} link={l} busy={pending} on={on && linking} act={act} />
              ),
            )}
          </ul>
        </section>
      ) : null}

      {on && linking ? <LinkForms code={view.code} busy={pending} act={act} /> : null}
      {on && !linking ? <p className={`mt-10 max-w-2xl ${MUTED}`}>Linking with friends opens soon.</p> : null}

      <section className={SECTION} aria-labelledby="h-dnd">
        <h2 id="h-dnd" className={H2}>
          Do not disturb
        </h2>
        <p className={`mt-2 ${MUTED}`}>
          {view.dnd
            ? "On. Friends can't queue songs for you, and songs waiting for you were dropped."
            : "Off. Your friends can add songs to your Spotify queue."}
        </p>
        <Button variant="outline" size="sm" className="mt-3" disabled={pending} onClick={() => act(() => setDoNotDisturbAction(!view.dnd))}>
          {view.dnd ? "Turn off" : "Turn on"}
        </Button>
      </section>

      {view.sent.length > 0 ? (
        <section className={SECTION} aria-labelledby="h-sent">
          <h2 id="h-sent" className={H2}>
            Songs you sent
          </h2>
          <ul className="mt-3 divide-y divide-border/60 border-t border-border/60">
            {view.sent.map((s) => {
              const name = nameOf.get(s.to) ?? "your friend";
              const note = s.state === "sent" ? "Sent" : (NOT_DELIVERED[s.reason ?? ""]?.(name) ?? "Not delivered");
              return (
                <li key={s.id} className="py-3">
                  <p className="text-[15px] sm:text-[0.9375rem]">
                    {s.title} by {s.artist}, to {name}
                  </p>
                  <p className={MUTED}>
                    {note}. {day(s.at)}
                  </p>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {view.received.length > 0 ? (
        <section className={SECTION} aria-labelledby="h-received">
          <h2 id="h-received" className={H2}>
            Songs sent to you
          </h2>
          <ul className="mt-3 divide-y divide-border/60 border-t border-border/60">
            {view.received.map((s) => (
              <li key={s.id} className="py-3">
                <p className="text-[15px] sm:text-[0.9375rem]">
                  {s.title} by {s.artist}, from {nameOf.get(s.from) ?? "a friend"}
                </p>
                <p className={MUTED}>
                  {RECEIVED[s.status] ?? (s.reason === "dnd" ? "Dropped: Do not disturb was on" : "Not added")}. {day(s.at)}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

type Act = <T extends { ok: boolean; error?: string }>(fn: () => Promise<T>, onOk?: (r: T) => void) => void;

function LinkForms({ code, busy, act }: { code: FriendsView["code"]; busy: boolean; act: Act }) {
  const [madeCode, setMadeCode] = useState<string | null>(null);
  const [myName, setMyName] = useState("");
  const [theirCode, setTheirCode] = useState("");
  const [askName, setAskName] = useState("");
  return (
    <section className={SECTION} aria-labelledby="h-link">
      <h2 id="h-link" className={H2}>
        Link a friend
      </h2>
      <div className="mt-3 divide-y divide-border/60 border-t border-border/60">
        <form
          className="py-4"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => createFriendCodeAction(myName), (r) => setMadeCode((r as unknown as { code: string }).code));
          }}
        >
          <p className="text-[15px] sm:text-[0.9375rem]">Give a friend your code</p>
          <label className="mt-3 block text-sm text-muted-foreground">
            Your name, as your friend will see it
            <input value={myName} onChange={(e) => setMyName(e.target.value)} maxLength={40} required className={FIELD} />
          </label>
          <Disclosure />
          <Button type="submit" size="sm" className="mt-3" disabled={busy}>
            {code ? "Make a new code" : "Make a code"}
          </Button>
          {madeCode ? (
            <p className="mt-3 text-[15px] sm:text-[0.9375rem]">
              Your code is <span className="font-mono tracking-wider">{madeCode}</span>. It works once, for 24 hours. Send it to your friend yourself.
            </p>
          ) : code ? (
            <p className={`mt-3 ${MUTED}`}>You have a code open until {new Date(code.expiresAt).toLocaleString()}. A new code replaces it.</p>
          ) : null}
        </form>
        <form
          className="py-4"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => redeemFriendCodeAction(theirCode, askName), () => setTheirCode(""));
          }}
        >
          <p className="text-[15px] sm:text-[0.9375rem]">Enter a friend&apos;s code</p>
          <label className="mt-3 block text-sm text-muted-foreground">
            Their code
            <input value={theirCode} onChange={(e) => setTheirCode(e.target.value)} maxLength={20} required autoComplete="off" className={`${FIELD} font-mono uppercase`} />
          </label>
          <label className="mt-3 block text-sm text-muted-foreground">
            Your name, as your friend will see it
            <input value={askName} onChange={(e) => setAskName(e.target.value)} maxLength={40} required className={FIELD} />
          </label>
          <Disclosure />
          <Button type="submit" size="sm" className="mt-3" disabled={busy}>
            Send request
          </Button>
        </form>
      </div>
    </section>
  );
}

// The tabs name what was compared (FRIENDS.md §4): my whole library against their public playlists,
// or one playlist of mine against one of theirs.
export const sideLabels = (name: string, kind: "library" | "playlists") =>
  kind === "library"
    ? { onlyMine: "Only in your library", onlyTheirs: `Only in ${name}'s playlists`, shared: "In both" }
    : { onlyMine: "Only in your playlist", onlyTheirs: `Only in ${name}'s playlist`, shared: "In both" };
type Side = "onlyMine" | "onlyTheirs" | "shared";

type Spec = { kind: "library" } | { kind: "playlists"; mine: string; theirs: string };

function FriendRow({ link, busy, linking, onUnlink }: { link: FriendLinkView; busy: boolean; linking: boolean; onUnlink: () => void }) {
  const [diff, setDiff] = useState<(FriendDiff & { spec: Spec }) | null>(null);
  const [lists, setLists] = useState<FriendPlaylists | null>(null);
  const [mine, setMine] = useState("");
  const [theirs, setTheirs] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [working, start] = useTransition();
  const run = <T extends { ok: boolean; error?: string }>(fn: () => Promise<T>, onOk: (r: T) => void) => {
    setError(null);
    start(async () => {
      const r = await settleAction(fn());
      if (r.ok) onOk(r as T);
      else setError(r.error ?? "Something went wrong.");
    });
  };
  // FRIENDS_LINKING off: the server refuses every read of a friend, so nothing here is enabled.
  const off = busy || working || !link.otherActive || !linking;
  return (
    <li className="py-4">
      <p className="text-[15px] sm:text-[0.9375rem]">{link.otherName}</p>
      <p className={MUTED}>
        {!linking
          ? "Linking with friends opens soon, so nothing is shared right now."
          : !link.otherActive
          ? `${link.otherName}'s account is paused, so nothing is shared right now.`
          : link.theyReadAt
            ? `${link.otherName} last compared with your public playlists on ${day(link.theyReadAt)}.`
            : `${link.otherName} hasn't compared with your public playlists yet.`}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" disabled={off} onClick={() => run(() => compareLibrariesAction(link.other), (r) => setDiff({ ...(r as FriendDiff), spec: { kind: "library" } }))}>
          Compare with your library
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={off}
          onClick={() =>
            run(() => friendPlaylistsAction(link.other), (r) => {
              const p = r as unknown as FriendPlaylists;
              setLists(p);
              setMine(p.mine[0]?.id ?? "");
              setTheirs(p.theirs[0]?.id ?? "");
            })
          }
        >
          Compare playlists
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || working} onClick={onUnlink}>
          Unlink
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {lists ? (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => comparePlaylistsAction(link.other, mine, theirs), (r) => setDiff({ ...(r as FriendDiff), spec: { kind: "playlists", mine, theirs } }));
          }}
        >
          <label className="block text-sm text-muted-foreground">
            Your playlist
            <select value={mine} onChange={(e) => setMine(e.target.value)} className={FIELD}>
              {lists.mine.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.trackCount})
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm text-muted-foreground">
            {link.otherName}&apos;s playlist
            <select value={theirs} onChange={(e) => setTheirs(e.target.value)} className={FIELD}>
              {lists.theirs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.trackCount})
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" size="sm" disabled={off || !mine || !theirs}>
            Compare
          </Button>
        </form>
      ) : null}
      {diff ? <DiffView friend={link.other} name={link.otherName} diff={diff} /> : null}
    </li>
  );
}

function DiffView({ friend, name, diff }: { friend: string; name: string; diff: FriendDiff & { spec: Spec } }) {
  const [side, setSide] = useState<Side>("onlyTheirs");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [saving, start] = useTransition();
  const labels = sideLabels(name, diff.spec.kind);
  const list: FriendList = diff[side];
  const defaultName = { onlyMine: `Mine, not ${name}'s`, onlyTheirs: `${name}'s, not mine`, shared: `Both me and ${name}` }[side];
  const save = () => {
    setNote(null);
    start(async () => {
      const r = await settleAction(saveFriendDiffAction(friend, diff.spec, side, title || defaultName));
      setNote(r.ok ? `Saved ${r.count} songs to a new playlist on your account.${r.cut ? " Only the first 2,000 fit." : ""}` : r.error);
    });
  };
  return (
    <div className="mt-4">
      <div role="tablist" className="flex flex-wrap gap-2">
        {(["onlyMine", "onlyTheirs", "shared"] as const).map((s) => (
          <Button key={s} role="tab" aria-selected={side === s} variant={side === s ? "secondary" : "ghost"} size="sm" onClick={() => setSide(s)}>
            {labels[s]}
            {side === s ? ` (${diff[s].count})` : null}
          </Button>
        ))}
      </div>
      <SongList list={list} />
      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="block text-sm text-muted-foreground">
          New playlist name
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={40} placeholder={defaultName} className={FIELD} />
        </label>
        <Button type="submit" size="sm" disabled={saving || list.count === 0}>
          Save as a playlist
        </Button>
      </form>
      {note ? <p className={`mt-2 ${MUTED}`}>{note}</p> : null}
    </div>
  );
}

function SongList({ list }: { list: FriendList }): ReactNode {
  if (list.count === 0) return <p className={`mt-3 ${MUTED}`}>No songs here.</p>;
  return (
    <>
      <ul className="mt-3 max-h-96 divide-y divide-border/40 overflow-y-auto border-y border-border/60">
        {list.songs.map((s) => (
          <li key={s.id} className="py-2">
            <p className="text-sm">{s.title}</p>
            <p className="text-xs text-muted-foreground">{s.artist}</p>
          </li>
        ))}
      </ul>
      {list.count > list.songs.length ? <p className={`mt-2 ${MUTED}`}>Showing the first {list.songs.length} of {list.count}.</p> : null}
    </>
  );
}
