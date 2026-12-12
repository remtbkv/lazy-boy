"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { MessageSquareText, X } from "lucide-react";
import { createDescribedPlaylistAction } from "@/app/(app)/actions";
import { settleAction } from "@/lib/home-recovery";
import { formatDuration } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

// "Describe a playlist" (docs/FEATURES.md, lane 70290). The user types what they want; the
// server turns ONLY those words into a rule (the model sees nothing else), runs it over their own
// store and answers with the rule in plain words (written by code), the count and the first rows.
// Nothing touches Spotify until Create. Rendered only when the server has an Anthropic key and
// the budget is not frozen (page.tsx). Markup follows Home's action dock (pill + bottom sheet);
// the primary button is inverted ink, because the amber accent means "playing now" only
// (docs/design/directions/COMMON.md §2).

type Row = { title: string; artist: string; album: string | null; durationMs: number | null; plays: number | null; uri: string };
type Preview = { restated: string[]; count: number; limit: number; rows: Row[]; uris: string[]; name: string };
/** A preview and the exact words it was asked for. */
type Asked = Preview & { text: string };
type Answer =
  | ({ ok: true; kind: "preview" } & Preview)
  | { ok: true; kind: "unsupported"; message: string }
  | { ok: false; error: string };

const MAX_TEXT = 300;

export function DescribePlaylist() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-11 shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-4 text-[13px] font-medium text-foreground/90 transition-colors active:bg-accent sm:h-10 sm:gap-2 sm:text-sm sm:hover:border-[color-mix(in_srgb,var(--border)_55%,var(--muted-foreground))] sm:hover:bg-accent"
      >
        <MessageSquareText className="size-4 shrink-0 text-muted-foreground sm:text-current" strokeWidth={1.9} />
        Describe
      </button>
      {open ? <DescribeSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DescribeSheet({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [name, setName] = useState("");
  // True once the user has typed a name of their own; a new preview then keeps it.
  const [ownName, setOwnName] = useState(false);
  const [pending, start] = useTransition();
  // The preview, its name and Create belong to the words they were asked for (finding 70645-2):
  // once the box holds other words (an edit, or an edit while the answer was on its way) the
  // preview is gone and the footer is back to Preview.
  const preview = asked && asked.text === text ? asked : null;
  const box = useRef<HTMLTextAreaElement>(null);

  // Same exit as the dock's sheet: every close path glides down, then unmounts.
  const [closing, setClosing] = useState(false);
  const requestClose = () => {
    setClosing((already) => {
      if (!already) setTimeout(onClose, 230);
      return true;
    });
  };
  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // requestClose closes over setState + onClose only; re-binding per render is noise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ask = async () => {
    if (!text.trim() || asking) return;
    setAsking(true);
    setError(null);
    setNote(null);
    setAsked(null);
    let answer: Answer;
    try {
      const res = await fetch("/api/playlists/describe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      answer = (await res.json().catch(() => ({ ok: false, error: "Something went wrong. Try again." }))) as Answer;
      if (res.status === 401) answer = { ok: false, error: "You're signed out. Sign in again to use this." };
    } catch {
      answer = { ok: false, error: "Couldn't reach the server. Try again." };
    }
    setAsking(false);
    if (!answer.ok) setError(answer.error);
    else if (answer.kind === "unsupported") setNote(answer.message);
    else {
      setAsked({ ...answer, text });
      if (!ownName) setName(answer.name);
    }
  };

  const create = () => {
    if (!preview || !name.trim()) return;
    start(async () => {
      const r = await settleAction(createDescribedPlaylistAction(name, preview.uris));
      if (r.ok) {
        toast.success(`Saved ${r.count} songs to "${r.name}"`);
        requestClose();
      } else setError(r.error);
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <button
        type="button"
        aria-label="Close"
        onClick={requestClose}
        className={cn("den-scrim absolute inset-0 bg-black/55", closing && "den-closing")}
      />
      <div
        role="dialog"
        aria-modal
        aria-label="Describe a playlist"
        className={cn(
          "den-sheet relative flex max-h-[78dvh] w-full flex-col rounded-t-2xl border border-border bg-popover pb-[env(safe-area-inset-bottom)] sm:max-h-[70vh] sm:max-w-md sm:rounded-2xl",
          closing && "den-closing",
        )}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5 sm:pt-4">
          <p className="text-[16px] leading-snug text-muted-foreground sm:text-[13px]">
            Say which songs you want, like “liked songs over 6 minutes I haven&apos;t played this year”. Only
            your words go to Anthropic&apos;s AI to be turned into a rule; none of your library or history does.
          </p>
          <button
            type="button"
            aria-label="Close"
            onClick={requestClose}
            className="-mr-2 -mt-1 flex size-[44px] shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:mt-0.5 sm:size-8"
          >
            <X className="size-6 sm:size-4" />
          </button>
        </div>

        <div className="px-5 pt-3">
          <textarea
            ref={box}
            value={text}
            maxLength={MAX_TEXT}
            rows={2}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void ask();
              }
            }}
            placeholder="Songs I played most in October that aren't in Gym"
            className="w-full resize-none rounded-xl border border-border bg-card px-3 py-2.5 text-[16px] text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none sm:text-sm"
          />
        </div>

        {error ? <p className="px-5 pt-2 text-[15px] text-destructive sm:text-[13px]">{error}</p> : null}
        {note ? <p className="px-5 pt-2 text-[15px] text-muted-foreground sm:text-[13px]">{note}</p> : null}

        {preview ? (
          <div className="thin-scroll mt-3 min-h-0 flex-1 overflow-y-auto border-t border-border/60">
            <ul className="space-y-0.5 px-5 pt-3 text-[15px] text-foreground/90 sm:text-[13px]">
              {preview.restated.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p className="px-5 pt-2 text-[15px] text-muted-foreground sm:text-[13px]">
              {preview.count === 0
                ? "No songs match."
                : preview.count > preview.uris.length
                  ? `${preview.count.toLocaleString("en-US")} songs match; the first ${preview.uris.length} will be added.`
                  : `${preview.count.toLocaleString("en-US")} ${preview.count === 1 ? "song matches" : "songs match"}.`}
            </p>
            <ul className="py-2">
              {preview.rows.map((r) => (
                <li key={r.uri} className="flex items-center gap-3 px-5 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] text-foreground sm:text-sm">{r.title}</span>
                    <span className="block truncate text-[13px] text-muted-foreground sm:text-xs">{r.artist}</span>
                  </span>
                  <span className="shrink-0 text-[13px] tabular-nums text-muted-foreground sm:text-xs">
                    {r.plays !== null ? `${r.plays} plays · ` : ""}
                    {formatDuration(r.durationMs)}
                  </span>
                </li>
              ))}
            </ul>
            {preview.uris.length > preview.rows.length ? (
              <p className="px-5 pb-2 text-[13px] text-muted-foreground sm:text-xs">
                and {preview.uris.length - preview.rows.length} more
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center gap-3 border-t border-border/60 px-5 py-4 mt-3">
          {preview && preview.uris.length > 0 ? (
            <>
              <input
                value={name}
                maxLength={100}
                onChange={(e) => {
                  setName(e.target.value);
                  setOwnName(e.target.value.trim() !== "");
                }}
                aria-label="Playlist name"
                className="h-12 min-w-0 flex-1 rounded-xl border border-border bg-card px-3 text-[16px] text-foreground focus:border-ring focus:outline-none sm:h-10 sm:text-sm"
              />
              <button
                type="button"
                onClick={create}
                disabled={pending || !name.trim()}
                className="h-12 shrink-0 rounded-xl bg-foreground px-5 text-[16px] font-semibold text-background transition-opacity disabled:opacity-40 sm:h-10 sm:rounded-lg sm:px-4 sm:text-sm"
              >
                {pending ? "Working…" : "Create playlist"}
              </button>
            </>
          ) : (
            <>
              <span className="flex-1" />
              <button
                type="button"
                onClick={() => void ask()}
                disabled={asking || !text.trim()}
                className="h-12 rounded-xl bg-foreground px-6 text-[16px] font-semibold text-background transition-opacity disabled:opacity-40 sm:h-10 sm:rounded-lg sm:px-5 sm:text-sm"
              >
                {asking ? "Working…" : "Preview"}
              </button>
            </>
          )}
        </div>
        {preview ? (
          <p className="-mt-2 px-5 pb-4 text-[13px] text-muted-foreground sm:text-xs">
            Not right? Change the words above and{" "}
            <button type="button" onClick={() => void ask()} className="min-h-[44px] font-medium text-foreground underline-offset-2 hover:underline sm:min-h-0">
              preview again
            </button>
            .
          </p>
        ) : null}
      </div>
    </div>
  );
}
