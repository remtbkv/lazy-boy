// The wording editor's reads and writes of the copy files (lib/copy/<area>.ts and the greetings),
// used by its dev-only save route. One write at a time, each over the file as it is on disk now, so
// an edit made in an editor meanwhile is kept.
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { AREAS } from "@/lib/copy";
import { parseEntries, parseGreetings, refusal, rewriteEntry, rewriteGreeting, tidy } from "@/lib/copy/rewrite";

export type Line = { now: string; was: string };
export type AreaLines = { file: string; title: string; path: string; lines: Record<string, Line> };
export type SaveResult = { ok: true; label: string; line: Line } | { ok: false; reason: string };

type Source = { file: string; title: string; path: string; parse: (s: string) => Record<string, string>; rewrite: typeof rewriteEntry };

export const SOURCES: Source[] = [
  ...AREAS.map((a) => ({ file: a.file, title: a.title, path: `src/lib/copy/${a.file}.ts`, parse: parseEntries, rewrite: rewriteEntry })),
  { file: "greetings", title: "Greetings", path: "src/content/greetings.md", parse: parseGreetings, rewrite: rewriteGreeting },
];

/** The file at the last commit, or null when git has none (a module not committed yet). */
async function committed(root: string, rel: string): Promise<string | null> {
  try {
    return (await promisify(execFile)("git", ["show", `HEAD:./${rel}`], { cwd: root, maxBuffer: 4 << 20 })).stdout;
  } catch {
    return null;
  }
}

const lineOf = (label: string, now: Record<string, string>, was: Record<string, string> | null): Line => ({
  now: now[label],
  was: was?.[label] ?? now[label],
});

/** Every area's lines as they are on disk, each beside its text at the last commit. */
export async function readLines(root: string): Promise<AreaLines[]> {
  return Promise.all(
    SOURCES.map(async (s) => {
      const [disk, head] = await Promise.all([readFile(path.join(root, s.path), "utf8"), committed(root, s.path)]);
      const now = s.parse(disk);
      const was = head === null ? null : s.parse(head);
      return { file: s.file, title: s.title, path: s.path, lines: Object.fromEntries(Object.keys(now).map((l) => [l, lineOf(l, now, was)])) };
    }),
  );
}

let last: Promise<unknown> = Promise.resolve();

/** Replace one line's text in its file, or say why not. */
export function saveLine(root: string, label: string, typed: string): Promise<SaveResult> {
  const run = async (): Promise<SaveResult> => {
    for (const s of SOURCES) {
      const file = path.join(root, s.path);
      const disk = await readFile(file, "utf8");
      const lines = s.parse(disk);
      if (!Object.hasOwn(lines, label)) continue;
      const old = lines[label];
      const text = tidy(old, typed);
      const reason = refusal(old, text);
      if (reason) return { ok: false, reason };
      const next = s.rewrite(disk, label, text);
      if (next !== disk) await writeFile(file, next);
      const head = await committed(root, s.path);
      return { ok: true, label, line: lineOf(label, { [label]: text }, head === null ? null : s.parse(head)) };
    }
    return { ok: false, reason: `No line is labeled ${label}.` };
  };
  const mine = last.then(run, run);
  last = mine.catch(() => {});
  return mine;
}
