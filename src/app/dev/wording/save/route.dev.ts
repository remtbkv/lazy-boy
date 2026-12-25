// The wording editor's file access (/dev/wording/save), `next dev` only: GET answers every line and
// its text at the last commit, POST { label, text } rewrites that one line in its copy module.
// Three locks: the file name (next.config.ts gives a build no `.dev.ts` routes), the 404 below when
// NODE_ENV is production, and requests from this machine's own page only, since it writes files: the
// socket says which machine (a caller can write any Host and Origin), the headers say which page.
import { readLines, saveLine } from "./files";
import { fromThisComputer } from "./peer";

const HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The refusal for a request this route does not serve, or null. */
function refused(req: Request, write: boolean): Response | null {
  if (process.env.NODE_ENV === "production") return new Response(null, { status: 404 });
  const host = req.headers.get("host") ?? "";
  if (!fromThisComputer() || !HOSTS.has(host.replace(/:\d+$/, ""))) return Response.json({ reason: "Only this computer can use the wording editor." }, { status: 403 });
  // Another site open in the same browser can post here too; its Origin is its own.
  if (write && req.headers.get("origin") !== `http://${host}`) return Response.json({ reason: "This save did not come from the wording editor." }, { status: 403 });
  return null;
}

export async function GET(req: Request): Promise<Response> {
  return refused(req, false) ?? Response.json(await readLines(process.cwd()), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request): Promise<Response> {
  const no = refused(req, true);
  if (no) return no;
  const body = (await req.json().catch(() => null)) as { label?: unknown; text?: unknown } | null;
  if (typeof body?.label !== "string" || typeof body.text !== "string") return Response.json({ reason: "A save needs a label and a text." }, { status: 400 });
  if (!/^[A-Z]+\d+$/.test(body.label)) return Response.json({ reason: "That is not a line's label." }, { status: 400 });
  const r = await saveLine(process.cwd(), body.label, body.text);
  return Response.json(r, { status: r.ok ? 200 : 422 });
}
