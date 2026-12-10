import { afterResponse } from "@/lib/after-response";
import { anthropicKey, askForRule } from "@/lib/ai/anthropic";
import { runRule, storeLoaders } from "@/lib/ai/describe-run";
import {
  DESCRIBE_DAILY_CAP,
  MAX_TEXT_CHARS,
  defaultPlaylistName,
  restateRule,
  unsupportedMessage,
  validateRule,
} from "@/lib/ai/rule";
import { currentMode } from "@/lib/budget/mode";
import { forUser, ledgerAdd } from "@/lib/db";
import { describePlaylistRows } from "@/lib/read-costs";
import { requireRouteUser } from "@/lib/require-user";
import { tzOffsetMinutes } from "@/lib/tz";

// "Describe a playlist" preview (docs/FEATURES.md, lane 70290). The user's words go to the model
// and come back as a candidate rule; the rule is validated (lib/ai/rule.ts) and run as ordinary
// reads over this user's store (lib/ai/describe-run.ts). Nothing here calls Spotify: Create is
// its own action (createDescribedPlaylistAction), pressed by the user. Nothing of the text or the
// model's answer is stored; the one write is the day's call count in meta.

/** Rows the preview shows; the uris cover every picked song, up to the rule's limit. */
const PREVIEW_ROWS = 20;

const fail = (status: number, error: string) =>
  Response.json({ ok: false, error }, { status, headers: { "cache-control": "private, no-store" } });

/** The user's day as YYYY-MM-DD: the model reads "this year" and "last month" against it. */
function localToday(offsetMin: number): string {
  return new Date(Date.now() + offsetMin * 60_000).toISOString().slice(0, 10);
}

export async function POST(req: Request) {
  // The gate first: an unauthenticated POST reaches no store, no key and no model.
  const user = await requireRouteUser();
  if (user instanceof Response) return user;
  const key = anthropicKey();
  if (!key) return fail(503, "Describe a playlist is off: no Anthropic API key is set.");
  if ((await currentMode()) === "freeze") {
    return fail(503, "Describe a playlist is paused while the app keeps under its monthly budget.");
  }

  let text: unknown;
  try {
    text = ((await req.json()) as { text?: unknown } | null)?.text;
  } catch {
    return fail(400, "Send the description as text.");
  }
  if (typeof text !== "string" || !text.trim()) return fail(400, "Type what you want in the playlist first.");
  if (text.length > MAX_TEXT_CHARS) return fail(400, `Keep the description under ${MAX_TEXT_CHARS} characters.`);
  const words = text.trim();

  const store = forUser(user.uid);
  let offsetMin: number;
  try {
    offsetMin = await tzOffsetMinutes(store);
    const n = await store.bumpDescribeCalls(new Date().toISOString().slice(0, 10));
    if (n > DESCRIBE_DAILY_CAP) {
      return fail(429, `You've used today's ${DESCRIBE_DAILY_CAP} descriptions. The count starts over at midnight UTC.`);
    }
  } catch {
    return fail(503, "Couldn't reach your library just now. Try again in a moment.");
  }

  const answer = await askForRule(words, localToday(offsetMin), key);
  if (!answer.ok) return fail(answer.status, answer.error);
  const v = validateRule(answer.input, words);
  if (v.kind === "invalid") return fail(422, `Lazy Boy couldn't use that: ${v.error} Try rewording it.`);
  if (v.kind === "unsupported") {
    return Response.json(
      { ok: true, kind: "unsupported", message: unsupportedMessage(v.askedFor) },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  const loaders = storeLoaders(store);
  let r: Awaited<ReturnType<typeof runRule>>;
  try {
    r = await runRule(v.rule, loaders, { offsetMin });
  } catch {
    return fail(503, "Couldn't read your library just now. Try again in a moment.");
  } finally {
    afterResponse(() => ledgerAdd("describe_playlist", describePlaylistRows(loaders.rowsRead())));
  }
  if (!r.ok) return fail(422, r.error);
  return Response.json(
    {
      ok: true,
      kind: "preview",
      restated: restateRule(v.rule, { playlists: r.playlistNames }),
      count: r.count,
      limit: v.rule.limit,
      rows: r.rows.slice(0, PREVIEW_ROWS),
      uris: r.uris,
      name: defaultPlaylistName(words),
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
