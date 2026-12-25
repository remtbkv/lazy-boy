// The bodies of the pages whose files read a session or a store before they render, so a frame cannot
// load them: the same markup around the same copy lines, with sample data for what they read. The
// lines are shared; the markup is a copy, and tests/copy-editor.test.ts fails when one of those pages
// shows a line this file does not.
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { DisconnectForm, ExportButton } from "@/app/(app)/disconnect/disconnect-form";
import { DenHome } from "@/app/(app)/home/den-home";
import { DockLoader } from "@/app/(app)/home/dock-loader";
import { HomeNotices } from "@/app/(app)/home/home-notices";
import { LockViewport } from "@/app/(app)/home/lock-viewport";
import { StableText } from "@/app/(app)/home/stable-text";
import { RequestRow } from "@/app/(app)/admin/requests/request-row";
import { ConsentLine } from "@/components/consent-line";
import { PlaylistThumb } from "@/components/playlist-thumb";
import { TrackList } from "@/components/track-list";
import { Button } from "@/components/ui/button";
import { account } from "@/lib/copy/account";
import { admin } from "@/lib/copy/admin";
import { auth as copy } from "@/lib/copy/auth";
import { fill } from "@/lib/copy/core";
import { home } from "@/lib/copy/home";
import { marks } from "@/lib/copy/marker";
import { playlist } from "@/lib/copy/playlist";
import { rich } from "@/lib/copy/rich";
import { shell } from "@/lib/copy/shell";
import { formatListenTime } from "@/lib/format";
import type { HomeStatus } from "@/lib/home-status";
import { runtimeZone } from "@/lib/play-day";
import { duplicatePositions } from "@/lib/spotify/domain";
import * as sample from "./data";

const PILL = "h-[44px] sm:h-11 w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85";
const SPOTIFY_APPS = "https://www.spotify.com/account/apps/";

// ---- (app)/home/page.tsx ----

// The greeting on Home's sample: greetings.md's first line, whose text the editor sends.
const greeting = { label: "GR1", text: "Back for more?" };
export function setGreeting(label: string, text: string): void {
  if (label === greeting.label) greeting.text = text;
}

const HEALTHY: HomeStatus = { health: { ok: true, staleForMs: 0, reason: null }, rpCooldownUntil: 0 };

export function HomePage({ status = HEALTHY, admin = false, empty = false, noGreetings = false }: { status?: HomeStatus; admin?: boolean; empty?: boolean; noGreetings?: boolean }) {
  const [open, close] = marks(greeting.label);
  const hello = noGreetings ? home("HM85") : open + fill(greeting.text, { name: "Rem" }) + close;
  return (
    <>
      <LockViewport />
      <main data-den-lock="" className="mx-auto w-full max-w-5xl flex-1 overflow-hidden px-4 pb-[calc(env(safe-area-inset-bottom)+4.75rem)] pt-5 sm:px-6 sm:pb-[4.75rem] sm:pt-6">
        <div className="flex h-full min-h-0 flex-col gap-4 sm:gap-6">
          <header className="den-home-band shrink-0">
            <h1 className="den-display text-4xl leading-tight tracking-tight sm:text-5xl">
              <StableText text={hello} />
            </h1>
          </header>
          <div className="den-home-band shrink-0">
            <DockLoader />
          </div>
          <HomeNotices status={status} renderedAt={sample.now} tz={runtimeZone()} admin={admin} />
          <DenHome
            daily={empty ? [] : sample.daily}
            allTime={empty ? { plays: 0, durationMs: 0, since: null } : sample.allTime}
            initialDay={sample.daily[0].day}
            initialTracks={empty ? [] : sample.today.map((t, i) => (i === 2 ? { ...t, pending: true } : t))}
            manifest={null}
            tz={runtimeZone()}
          />
        </div>
      </main>
    </>
  );
}

// ---- (app)/playlists/[id]/page.tsx ----

function BackToPlaylists() {
  return (
    <Link
      href="/playlists"
      className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-white/25 hover:bg-accent hover:text-foreground"
    >
      <ArrowLeft className="size-4" />
      {playlist("PD1")}
    </Link>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">{children}</div>
);

/** `note`: the whole page is one sentence. `failed`: the header is there and the songs are not. */
export function PlaylistPage({ note, failed, unnamed, tracks = sample.tracks }: { note?: string; failed?: string; unnamed?: boolean; tracks?: typeof sample.tracks }) {
  const { image } = sample.playlists[2];
  const name = unnamed ? playlist("PD2") : sample.playlists[2].name;
  const totalMs = tracks.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6">
      <div className="space-y-6">
        <BackToPlaylists />
        {note ? (
          <Note>{note}</Note>
        ) : (
          <>
            <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
              <a href="#" aria-label={shell("SH20")} className="block w-40 shrink-0">
                <PlaylistThumb src={image} name={name} priority />
              </a>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-3xl font-bold tracking-tight select-text">{name}</h1>
                <p className="mt-1.5 text-sm text-muted-foreground">{playlist("PD3", { n: tracks.length })}</p>
                <p className="text-sm text-muted-foreground">{formatListenTime(totalMs)}</p>
              </div>
            </div>
            {failed ? (
              <Note>{failed}</Note>
            ) : (
              <TrackList tracks={tracks} duplicatePositions={duplicatePositions(tracks)} playlistId="sample2" canRemove />
            )}
          </>
        )}
      </div>
    </main>
  );
}

// ---- (app)/disconnect/page.tsx ----

export function DisconnectPage({ rem = false }: { rem?: boolean }) {
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 p-6 text-sm">
      <h1 className="text-2xl font-semibold tracking-tight">{account("AC10")}</h1>
      {rem ? (
        <p>{account("AC11")}</p>
      ) : (
        <>
          <p>{account("AC12")}</p>
          <ExportButton />
          <DisconnectForm />
          <p className="text-muted-foreground">
            {rich(account, "AC20", {
              link: (
                <a href={SPOTIFY_APPS} className="underline underline-offset-4">
                  spotify.com/account/apps
                </a>
              ),
            })}
          </p>
        </>
      )}
    </main>
  );
}

// ---- (app)/admin/requests/page.tsx ----

export function RequestsPage({ empty = false }: { empty?: boolean }) {
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 p-6 text-sm">
      <h1 className="text-2xl font-semibold tracking-tight">{admin("AD1")}</h1>
      <p>
        <a href="#" className="underline">
          {admin("AD2")}
        </a>
      </p>
      {empty ? (
        <p>{admin("AD3")}</p>
      ) : (
        <ul className="space-y-4">
          <RequestRow id="a" name="Ana" email="ana@example.com" decisions={["approve", "added", "decline"]} />
          <RequestRow id="b" name="Milo" email="milo@example.com" decisions={[]} linkable />
        </ul>
      )}
    </main>
  );
}

// ---- (auth): login, reconnect, signed-out, disconnected ----

export function LoginPage({ failed, code }: { failed?: string; code?: string }) {
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      <div className="w-full max-w-sm space-y-8 text-center">
        <div className="space-y-3">
          <img src="/lazyboy-recliner.svg" alt={shell("SH1")} className="mx-auto h-40 w-44" />
          <h1 className="text-2xl font-semibold tracking-tight">{shell("SH1")}</h1>
          <p className="text-sm text-muted-foreground">{copy("AU1")}</p>
        </div>
        {failed && (
          <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
            {failed}
            {code && <span className="mt-1 block text-xs text-muted-foreground">{code}</span>}
          </p>
        )}
        <form>
          <Button type="submit" size="lg" className={PILL}>
            {copy("AU2")}
          </Button>
          <ConsentLine />
        </form>
      </div>
    </main>
  );
}

function Centered({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function ReconnectPage({ line }: { line: string }) {
  return (
    <Centered title={account("AC6")}>
      <p>{line}</p>
      <form>
        <Button type="submit" size="lg" className={PILL}>
          {account("AC9")}
        </Button>
      </form>
    </Centered>
  );
}

export function SignedOutPage() {
  return (
    <Centered title={account("AC1")}>
      <p>{account("AC2")}</p>
      <p>{rich(account, "AC3", { signIn: <Link href="/login" className="underline underline-offset-4">{account("AC4")}</Link> })}</p>
      <p className="text-muted-foreground">{account("AC5")}</p>
    </Centered>
  );
}

export function DisconnectedPage() {
  return (
    <Centered title={account("AC26")}>
      <p>{account("AC27")}</p>
      <p>{account("AC28")}</p>
      <p>
        {rich(account, "AC29", {
          link: (
            <a href={SPOTIFY_APPS} className="underline underline-offset-4">
              spotify.com/account/apps
            </a>
          ),
        })}
      </p>
    </Centered>
  );
}
