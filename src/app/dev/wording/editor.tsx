"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FrameApi, FrameMessage, Unseen } from "./frame/frame";
import type { AreaLines, Line, SaveResult } from "./save/files";
import { VIEWS, type View } from "./views";

// The page around the views (page.dev.tsx): the areas and their jump list, the width switch, the
// lines that show nowhere to click, and the box a line is edited in. It loads no copy module, so
// saving a line, which changes one, never reloads this page; each frame does load them and is told
// the new text. Its own words are not the app's and are not in lib/copy.

type Lines = Record<string, Line>;
type Rect = { left: number; top: number; width: number; height: number };
/** The line being edited: over its text in a view, or in its row of a list. */
type Editing = { label: string; at: string; rect?: Rect; font?: number };
type Save = (label: string, text: string) => Promise<string | null>;

const SAVE = "/dev/wording/save";
const PHONE = 390;
const HOW: Record<Unseen["how"], string> = {
  hidden: "not visible in this state",
  placeholder: "grey text in an empty box",
  title: "shows on hover",
  "aria-label": "read aloud by screen readers",
  alt: "read aloud for a picture",
};
const changed = (l: Line) => l.now !== l.was;

/** One frame's page, once it has loaded. */
const apiOf = (f: HTMLIFrameElement | null) => (f?.contentWindow as (Window & { wording?: FrameApi }) | null | undefined)?.wording;

export function WordingEditor() {
  const [areas, setAreas] = useState<AreaLines[] | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());

  const load = useCallback(async () => {
    try {
      const r = await fetch(SAVE);
      if (!r.ok) throw new Error(`the server answered ${r.status}`);
      setAreas((await r.json()) as AreaLines[]);
      setTrouble(null);
    } catch (e) {
      setTrouble(`Couldn't read the wording files: ${(e as Error).message}.`);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the lines are read once the page is up
    void load();
  }, [load]);

  const lines = useMemo<Lines>(() => Object.assign({}, ...(areas ?? []).map((a) => a.lines)), [areas]);
  const count = Object.values(lines).filter(changed).length;

  const save = useCallback<Save>(async (label, text) => {
    let r: SaveResult;
    try {
      const res = await fetch(SAVE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label, text }) });
      r = (await res.json()) as SaveResult;
    } catch {
      return "The save did not reach the dev server. Is `npm run dev` still running?";
    }
    if (!r.ok) return r.reason;
    const { line } = r;
    setAreas((all) => all?.map((a) => (label in a.lines ? { ...a, lines: { ...a.lines, [label]: line } } : a)) ?? all);
    for (const f of frames.current.values()) apiOf(f)?.show({ [label]: line.now });
    setSaved(`${label} saved`);
    return null;
  }, []);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(null), 2500);
    return () => clearTimeout(t);
  }, [saved]);

  // A frame that just loaded has the texts its modules were built with: give it the ones on disk.
  const linesNow = useRef(lines);
  useEffect(() => {
    linesNow.current = lines;
  }, [lines]);
  const texts = useCallback(() => Object.fromEntries(Object.entries(linesNow.current).map(([l, x]) => [l, x.now])), []);
  const register = useCallback((id: string, f: HTMLIFrameElement | null) => {
    if (f) frames.current.set(id, f);
    else frames.current.delete(id);
  }, []);

  const shared = { lines, save, editing, setEditing };
  if (!areas) return <p className="p-8 text-sm">{trouble ?? "Reading the wording files…"}</p>;
  return (
    <div className="min-h-dvh select-text bg-[#101014] text-[#e8e8ec]">
      <header className="sticky top-0 z-50 border-b border-white/10 bg-[#101014]/95 backdrop-blur">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-2.5 text-sm">
          <h1 className="font-semibold">Wording</h1>
          <div className="flex rounded-md border border-white/15 p-0.5" role="group" aria-label="Width">
            {[false, true].map((p) => (
              <button key={String(p)} type="button" aria-pressed={phone === p} onClick={() => setPhone(p)} className="rounded px-2.5 py-1 text-xs aria-pressed:bg-white/15">
                {p ? "Phone, 390 px" : "Desktop"}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-pressed={onlyChanged}
            onClick={() => {
              setOnlyChanged(!onlyChanged);
              window.scrollTo(0, 0);
              void load(); // a commit since then empties the list
            }}
            className="rounded-md border border-white/15 px-2.5 py-1.5 text-xs aria-pressed:bg-white/15"
          >
            Changed since last commit ({count})
          </button>
          <span role="status" className="text-xs text-[#8fd19e]">{saved}</span>
          <span className="ml-auto text-xs text-white/50">Click any text to change it. Enter saves, Esc leaves it.</span>
        </div>
        {!onlyChanged && (
          <nav aria-label="Areas" className="flex gap-1 overflow-x-auto px-4 pb-2 text-xs">
            {areas.map((a) => (
              <a key={a.file} href={`#${a.file}`} className="shrink-0 rounded-full px-2.5 py-1 text-white/70 hover:bg-white/10 hover:text-white">
                {a.title}
              </a>
            ))}
          </nav>
        )}
      </header>
      {trouble && <p className="px-5 py-3 text-sm text-[#ff9c8f]">{trouble}</p>}
      <main className="px-5 pb-40">
        {onlyChanged ? (
          <Changed areas={areas} {...shared} />
        ) : (
          areas.map((a) => (
            <section key={a.file} id={a.file} className="scroll-mt-28 pt-10">
              <h2 className="text-lg font-semibold">{a.title}</h2>
              <p className="mt-0.5 font-mono text-xs text-white/40">{a.path}</p>
              {a.file === "legal" && (
                <p className="mt-2 max-w-2xl text-sm text-[#f5b942]">
                  These pages must stay true of what the app does. A change to what they promise also needs a new TERMS_VERSION in src/lib/terms.ts.
                </p>
              )}
              {VIEWS.filter((v) => v.area === a.file).map((v) => (
                <Showing key={v.id} view={v} phone={phone} register={register} texts={texts} {...shared} />
              ))}
              <details className="mt-8" open={a.file === "greetings"}>
                <summary className="cursor-pointer text-sm text-white/70">
                  Every line in {a.title} ({Object.keys(a.lines).length})
                </summary>
                <List at={`all-${a.file}`} labels={Object.keys(a.lines)} {...shared} />
              </details>
            </section>
          ))
        )}
      </main>
    </div>
  );
}

type Shared = { lines: Lines; save: Save; editing: Editing | null; setEditing: (e: Editing | null) => void };

/** A view loads before it scrolls into sight and is let go of beyond this. */
const NEAR = "1400px 0px";

// Views load three at a time, the one nearest the middle of the screen first, so a jump down the
// page shows the views it landed on before the ones around them.
const LOADERS = 3;
const waiting = new Map<Element, () => void>();
let loading = 0;
function pump(): void {
  const far = (el: Element) => {
    const r = el.getBoundingClientRect();
    return Math.abs((r.top + r.bottom) / 2 - window.innerHeight / 2);
  };
  while (loading < LOADERS && waiting.size) {
    const [el, go] = [...waiting].sort(([a], [b]) => far(a) - far(b))[0];
    waiting.delete(el);
    loading++;
    go();
  }
}
/** Ask to load; `start` runs in this view's turn. The answer gives the turn, or the place in line, back. */
function takeTurn(el: Element, start: () => void): () => void {
  let state: "waiting" | "loading" | "done" = "waiting";
  waiting.set(el, () => {
    state = "loading";
    start();
  });
  queueMicrotask(pump);
  return () => {
    if (state === "loading") loading--;
    else if (state === "waiting") waiting.delete(el);
    state = "done";
    pump();
  };
}

function Showing({ view, phone, register, texts, ...shared }: Shared & { view: View; phone: boolean; register: (id: string, f: HTMLIFrameElement | null) => void; texts: () => Record<string, string> }) {
  const { lines, save, editing, setEditing } = shared;
  const spot = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [near, setNear] = useState(false);
  const [turn, setTurn] = useState(false);
  const loaded = useRef(() => {});
  const [unseen, setUnseen] = useState<Unseen[]>([]);
  const [error, setError] = useState<string | null>(null);
  // A `grow` view is as tall as its page, which is another height at each width.
  const [grown, setGrown] = useState<{ phone: boolean; height: number } | null>(null);
  const base = view.height[phone ? 1 : 0];
  const height = view.grow && grown?.phone === phone ? grown.height : base;

  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { rootMargin: NEAR });
    io.observe(spot.current!);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!near) return;
    const done = takeTurn(spot.current!, () => setTurn(true));
    loaded.current = done;
    return () => {
      done();
      setTurn(false);
    };
  }, [near]);

  useEffect(() => {
    const hear = (e: MessageEvent<FrameMessage>) => {
      if (e.source !== frame.current?.contentWindow || e.data?.from !== "wording") return;
      const m = e.data;
      if (m.type === "ready") {
        setError(null);
        apiOf(frame.current)?.show(texts());
      } else if (m.type === "seen") {
        loaded.current();
        setUnseen(m.unseen);
        if (view.grow) setGrown((g) => ({ phone, height: Math.max(m.height, g?.phone === phone ? 200 : base) }));
      } else if (m.type === "edit") setEditing({ label: m.label, at: view.id, rect: m.rect, font: m.font });
      else setError(m.error);
    };
    window.addEventListener("message", hear);
    return () => window.removeEventListener("message", hear);
  }, [base, phone, setEditing, texts, view]);

  // Menus and sheets sit where the presses put them, so a new width opens the state again.
  const width = useRef(phone);
  useEffect(() => {
    if (width.current === phone) return;
    width.current = phone;
    const t = setTimeout(() => apiOf(frame.current)?.restart(), 200);
    return () => clearTimeout(t);
  }, [phone]);

  const listed = [
    ...unseen.filter((u) => u.label in lines),
    ...(view.also ?? []).filter((l) => l in lines && !unseen.some((u) => u.label === l)).map((label) => ({ label, how: null })),
  ];
  const mine = editing?.at === view.id ? editing : null;
  return (
    <figure className="mt-6" data-view={view.id}>
      <figcaption className="mb-2 text-sm font-medium text-white/80">{view.title}</figcaption>
      <div ref={spot} className="relative" style={{ width: phone ? PHONE : "100%", height }}>
        {turn && (
          <iframe
            title={view.title}
            onError={() => loaded.current()}
            src={`/dev/wording/frame?view=${view.id}`}
            ref={(f) => {
              frame.current = f;
              register(view.id, f);
            }}
            className="size-full rounded-lg border border-white/10 bg-[#0a0a0c]"
          />
        )}
        {mine?.rect && lines[mine.label] && (
          <Box key={mine.label} label={mine.label} line={lines[mine.label]} save={save} done={() => setEditing(null)} over={{ ...mine.rect, room: phone ? PHONE : undefined, font: mine.font ?? 14 }} />
        )}
      </div>
      {error && <p className="mt-2 text-sm text-[#ff9c8f]">{error}</p>}
      {listed.length > 0 && (
        <List at={`list-${view.id}`} title="Not visible above" labels={listed.map((l) => l.label)} notes={Object.fromEntries(listed.map((l) => [l.label, l.how ? HOW[l.how] : "not in this picture"]))} {...shared} />
      )}
    </figure>
  );
}

/** Lines as rows, each edited in place. */
function List({ at, title, labels, notes, was = false, lines, save, editing, setEditing }: Shared & { at: string; title?: string; labels: string[]; notes?: Record<string, string>; was?: boolean }) {
  return (
    <div className="mt-3 max-w-3xl">
      {title && <p className="text-xs text-white/45">{title}</p>}
      <ul className="mt-1 divide-y divide-white/5 text-sm">
        {labels.map((l) => (
          <li key={l} className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-baseline gap-x-3 py-1.5" title={l}>
            <span className="font-mono text-xs text-[#f5b942]">{l}</span>
            <div className="min-w-0">
              {was && <p className="text-white/40 line-through">{lines[l].was}</p>}
              {editing?.at === at && editing.label === l ? (
                <Box label={l} line={lines[l]} save={save} done={() => setEditing(null)} />
              ) : (
                <button type="button" onClick={() => setEditing({ label: l, at })} className="-mx-1.5 rounded px-1.5 py-0.5 text-left hover:bg-white/10">
                  {lines[l].now}
                </button>
              )}
              {notes?.[l] && <span className="ml-2 text-xs text-white/40">{notes[l]}</span>}
              {was && (
                <button type="button" onClick={() => void save(l, lines[l].was)} className="ml-2 text-xs text-white/60 underline underline-offset-2 hover:text-white">
                  Put back
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Changed({ areas, ...shared }: Shared & { areas: AreaLines[] }) {
  // A line keeps its row while it is being edited or just after, so putting one back does not move the rest.
  const [rows] = useState(() => new Set(areas.flatMap((a) => Object.entries(a.lines).filter(([, x]) => changed(x)).map(([l]) => l))));
  const listed = areas.map((a) => ({ ...a, labels: Object.keys(a.lines).filter((l) => rows.has(l) || changed(a.lines[l])) })).filter((a) => a.labels.length);
  if (!listed.length) return <p className="pt-10 text-sm text-white/60">Nothing has changed since the last commit.</p>;
  return listed.map((a) => (
    <section key={a.file} className="pt-10">
      <h2 className="text-lg font-semibold">{a.title}</h2>
      <p className="mt-0.5 font-mono text-xs text-white/40">{a.path}</p>
      <List at={`changed-${a.file}`} labels={a.labels} was {...shared} />
    </section>
  ));
}

/** The box a line is typed in. Enter or leaving it saves; a save that is refused stays open and says why. */
function Box({ label, line, save, done, over }: { label: string; line: Line; save: Save; done: () => void; over?: Rect & { room?: number; font: number } }) {
  const [text, setText] = useState(line.now);
  const [reason, setReason] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const busy = useRef(false);
  const closed = useRef(false);

  useLayoutEffect(() => {
    const el = area.current!;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [text]);
  useEffect(() => {
    area.current?.focus({ preventScroll: true });
    area.current?.select();
  }, []);

  const leave = () => {
    closed.current = true;
    done();
  };
  const commit = async () => {
    if (busy.current || closed.current) return;
    if (text === line.now) return leave();
    busy.current = true;
    const no = await save(label, text);
    busy.current = false;
    if (no === null) leave();
    else setReason(no);
  };
  const names = [...new Set(line.now.match(/\{\w+\}/g) ?? [])];
  const width = over ? Math.max(260, over.width + 24) : undefined;
  const left = over ? Math.max(0, over.room ? Math.min(over.left - 9, over.room - 260) : over.left - 9) : undefined;
  return (
    <div className={over ? "absolute z-40 max-w-full" : "max-w-2xl"} style={over ? { left, top: over.top - 7, width } : undefined}>
      <textarea
        ref={area}
        aria-label={`${label}, ${line.was}`}
        value={text}
        rows={1}
        onChange={(e) => {
          setText(e.target.value);
          setReason(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") leave();
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void commit();
        }}
        onBlur={() => void commit()}
        style={{ fontSize: Math.min(28, Math.max(13, over?.font ?? 14)) }}
        className="block w-full resize-none overflow-hidden rounded-md border border-[#f5b942] bg-[#1c1c22] px-2 py-1.5 leading-snug text-white shadow-2xl outline-none"
      />
      <p className="mt-1 w-fit rounded bg-[#1c1c22] px-1.5 py-0.5 text-xs text-white/60 shadow">
        <span className="font-mono text-[#f5b942]">{label}</span>
        {names.length > 0 && ` Keep ${names.join(" and ")}: the app fills ${names.length > 1 ? "them" : "it"} in.`}
      </p>
      {reason && (
        <p role="alert" className="mt-1 rounded bg-[#3a1614] px-2 py-1 text-xs text-[#ffb4a9] shadow">
          {reason}
        </p>
      )}
    </div>
  );
}
