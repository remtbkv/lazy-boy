// The wording editor (src/app/dev/wording; lane 72762, Rem, Dec 24, 2026): it exists under `next dev`
// alone, a save changes one line of one file, and its views name real lines. The placeholder guard
// and the one-line rewrite as pure functions are in copy-modules.test.ts.
import { channel } from "node:diagnostics_channel";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close, marksIn, open } from "@/app/dev/wording/frame/marks";
import { SCENES } from "@/app/dev/wording/frame/scenes";
import FramePage from "@/app/dev/wording/frame/page.dev";
import WordingPage from "@/app/dev/wording/page.dev";
import { readLines, saveLine, SOURCES } from "@/app/dev/wording/save/files";
import { watchPeers } from "@/app/dev/wording/save/peer";
import { GET, POST } from "@/app/dev/wording/save/route.dev";
import { VIEWS } from "@/app/dev/wording/views";
import { AREAS } from "@/lib/copy";

const ROOT = path.resolve(__dirname, "..");
const LABELS = new Set(AREAS.flatMap((a) => Object.keys(a.say.entries)));
const request = (init?: RequestInit, host = "127.0.0.1:3000") =>
  new Request(`http://${host}/dev/wording/save`, { ...init, headers: { host, ...(init?.headers as Record<string, string>) } });
const post = (body: unknown, headers: Record<string, string> = { origin: "http://127.0.0.1:3000" }, host?: string) =>
  request({ method: "POST", body: JSON.stringify(body), headers }, host);

/** What Node says when a request arrives over a socket from `remoteAddress`. */
const arrive = (remoteAddress: string | undefined) => channel("http.server.request.start").publish({ request: { socket: { remoteAddress } } });

watchPeers();
beforeEach(() => arrive("127.0.0.1"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("the editor is not in production", () => {
  it("both pages answer 404 when NODE_ENV is production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => WordingPage()).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(FramePage({ searchParams: Promise.resolve({ view: "home" }) })).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("the save route answers 404 to a read and to a write, and writes nothing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const before = readFileSync(path.join(ROOT, "src/lib/copy/home.ts"), "utf8");
    expect((await GET(request())).status).toBe(404);
    expect((await POST(post({ label: "HM1", text: "Carry on" }))).status).toBe(404);
    expect(readFileSync(path.join(ROOT, "src/lib/copy/home.ts"), "utf8")).toBe(before);
  });

  it("only `next dev` reads its files as routes: any other config has Next's own page extensions", async () => {
    const config = async (env: string) => {
      vi.resetModules();
      vi.stubEnv("NODE_ENV", env);
      return (await import("../next.config")).default;
    };
    for (const env of ["production", "test"]) {
      const c = await config(env);
      expect(c.pageExtensions).toBeUndefined();
      expect((await c.headers!()).map((h) => h.source)).toEqual(["/:path*"]);
    }
    const dev = await config("development");
    expect(dev.pageExtensions).toEqual(["tsx", "ts", "jsx", "js", "dev.tsx", "dev.ts"]);
    expect((await dev.headers!()).at(-1)).toEqual({ source: "/dev/wording/:path*", headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }] });
  });

  it("no file of it has a name a build reads as a route", () => {
    const files = readdirSync(path.join(ROOT, "src/app/dev"), { recursive: true }) as string[];
    expect(files.filter((f) => /(^|\/)(page|route|layout|template|default|loading|error|not-found)\.(tsx|ts|jsx|js)$/.test(f))).toEqual([]);
  });
});

describe("the save route answers this computer's own page only", () => {
  it("refuses another host, and a write from another origin or with none", async () => {
    expect((await GET(request({}, "10.0.0.5:3000"))).status).toBe(403);
    expect((await POST(post({ label: "HM1", text: "x" }, { origin: "https://example.com" }))).status).toBe(403);
    expect((await POST(post({ label: "HM1", text: "x" }, {}))).status).toBe(403);
  });
  it("refuses a socket that is another computer's, or not known, whatever the headers say", async () => {
    const before = readFileSync(path.join(ROOT, "src/lib/copy/home.ts"), "utf8");
    for (const from of ["10.0.0.5", "::ffff:10.0.0.5", "fe80::1", "128.0.0.1", undefined]) {
      arrive(from);
      expect([from, (await GET(request())).status]).toEqual([from, 403]);
      expect([from, (await POST(post({ label: "HM1", text: "Carry on" }))).status]).toEqual([from, 403]);
    }
    expect(readFileSync(path.join(ROOT, "src/lib/copy/home.ts"), "utf8")).toBe(before);
    for (const from of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      arrive(from);
      expect([from, (await GET(request())).status]).toEqual([from, 200]);
    }
  });
  it("reads the address off a real request's socket", async () => {
    arrive(undefined);
    const server = createServer(async (_req, res) => res.end(String((await GET(request())).status)));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      expect(await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).text()).toBe("200");
    } finally {
      server.close();
    }
  });
  it("`npm run dev` listens on this computer alone, and starts the socket watch", async () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: { dev: string } };
    expect(scripts.dev).toBe("next dev -H 127.0.0.1");
    expect(readFileSync(path.join(ROOT, "src/instrumentation.ts"), "utf8")).toMatch(/NODE_ENV === "development"[^}]*save\/peer"\)\)\.watchPeers\(\)/);
  });
  it.each(["constructor", "__proto__", "toString", "home", ""])("a label %j is refused with 400, not thrown on", async (label) => {
    expect((await POST(post({ label, text: "x" }))).status).toBe(400);
  });
  it("refuses a body with no label or text, and an edit the guard stops, with the reason", async () => {
    expect((await POST(post({ label: "HM1" }))).status).toBe(400);
    const r = await POST(post({ label: "HM21", text: "Resuming it" }));
    expect(r.status).toBe(422);
    expect(((await r.json()) as { reason: string }).reason).toContain("{name} is missing");
  });
});

describe("a save", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "wording-"));
    mkdirSync(path.join(root, "src/content"), { recursive: true });
    cpSync(path.join(ROOT, "src/lib/copy"), path.join(root, "src/lib/copy"), { recursive: true });
    cpSync(path.join(ROOT, "src/content/greetings.md"), path.join(root, "src/content/greetings.md"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

  it("changes that one line of its file and no other byte of any; saving the old text puts every byte back", async () => {
    const before = Object.fromEntries(SOURCES.map((s) => [s.path, read(s.path)]));
    const typed = 'Welcome in. "Fifty" plays \\ and a tab\u2019s worth.';
    expect(await saveLine(root, "HM51", typed)).toMatchObject({ ok: true, line: { now: typed } });
    for (const s of SOURCES) {
      const [a, b] = [before[s.path].split("\n"), read(s.path).split("\n")];
      expect(b.length).toBe(a.length);
      const moved = b.filter((l, i) => l !== a[i]);
      expect(moved).toEqual(s.file === "home" ? [`  HM51: ${JSON.stringify(typed)},`] : []);
    }
    await saveLine(root, "HM51", AREAS.find((a) => a.file === "home")!.say.entries.HM51);
    for (const s of SOURCES) expect(read(s.path)).toBe(before[s.path]);
  });

  it("two at once in one file both land", async () => {
    await Promise.all([saveLine(root, "HM1", "Carry on"), saveLine(root, "HM3", "Tidy")]);
    const lines = (await readLines(root)).find((a) => a.file === "home")!.lines;
    expect([lines.HM1.now, lines.HM3.now]).toEqual(["Carry on", "Tidy"]);
  });

  it("a greeting changes in greetings.md; a label nothing has is refused", async () => {
    expect(await saveLine(root, "GR1", "Hello, {name}")).toEqual({ ok: false, reason: "{name} is not something the app fills in here. This text has none." });
    expect(await saveLine(root, "GR1", "Hello again")).toMatchObject({ ok: true });
    expect(read("src/content/greetings.md")).toContain("\n- Hello again\n");
    expect(await saveLine(root, "ZZ1", "x")).toEqual({ ok: false, reason: "No line is labeled ZZ1." });
    expect(await saveLine(root, "constructor", "x")).toMatchObject({ ok: false });
  });
});

describe("the views", () => {
  it("each has a scene, each scene a view, and every line and area they name exists", () => {
    expect(VIEWS.map((v) => v.id).sort()).toEqual(Object.keys(SCENES).sort());
    expect(new Set(VIEWS.map((v) => v.id)).size).toBe(VIEWS.length);
    expect(VIEWS.filter((v) => !AREAS.some((a) => a.file === v.area)).map((v) => v.id)).toEqual([]);
    expect(VIEWS.flatMap((v) => v.also ?? []).filter((l) => !LABELS.has(l))).toEqual([]);
  });

  // frame/pages.tsx copies the markup of the pages a frame cannot load. A line added to one of them
  // must be added there too, or the editor would show the page without it.
  it.each([
    "(app)/home/page.tsx",
    "(app)/playlists/[id]/page.tsx",
    "(app)/disconnect/page.tsx",
    "(app)/admin/requests/page.tsx",
    "(auth)/login/page.tsx",
    "(auth)/reconnect/page.tsx",
    "(auth)/signed-out/page.tsx",
    "(auth)/disconnected/page.tsx",
  ])("%s shows no line its copy in the editor leaves out", (page) => {
    const named = (rel: string) => [...readFileSync(path.join(ROOT, rel), "utf8").matchAll(/"([A-Z]+\d+)"/g)].map((m) => m[1]).filter((l) => LABELS.has(l));
    const drawn = new Set(["pages", "scenes"].flatMap((f) => named(`src/app/dev/wording/frame/${f}.tsx`)));
    const lines = named(`src/app/${page}`);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => !drawn.has(l))).toEqual([]);
  });
});

describe("the invisible marks", () => {
  it("name every label, nested ones and neighbors included, and hold nothing that shows", () => {
    for (const l of [...LABELS, "GR12"]) {
      expect(marksIn(open(l) + "text" + close(l))).toMatchObject([{ label: l, opens: true }, { label: l, opens: false }]);
      expect((open(l) + close(l)).replace(/[\u200c\u200d\u200e]/g, "")).toBe("");
    }
    const s = open("HM31") + "as of " + open("HM32") + "just now" + close("HM32") + close("HM31") + open("HM1") + close("HM1");
    expect(marksIn(s).map((m) => (m.opens ? "+" : "-") + m.label)).toEqual(["+HM31", "+HM32", "-HM32", "-HM31", "+HM1", "-HM1"]);
  });
});
