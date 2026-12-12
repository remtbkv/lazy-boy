// "Describe a playlist" (lane 70290): the one call to Anthropic's Messages API, and the only file
// in the app that names it (tests/lane70290-describe-config.test.ts). Plain fetch, no SDK.
//
// What leaves: the static system prompt (prompt.ts: the rule's fields, invented examples, today's
// date) and the user's typed text. Nothing else, by construction: askForRule takes those two and
// the key, and no store or Spotify value. The model gets no conversation, no memory and no tool
// it can act through; its forced tool call is parsed into a candidate rule, which rule.ts
// validates. Its answer is never stored.
//
// Spend: a small max_tokens, a 15 s timeout, one retry on 429 or 5xx, and the route's per-user
// daily cap (rule.ts DESCRIBE_DAILY_CAP). Off without ANTHROPIC_API_KEY and in freeze mode.
import "server-only";
import type { Mode } from "@/lib/budget/modes";
import { systemPrompt } from "./prompt";
import { RULE_TOOL } from "./rule";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
/** The current Sonnet model (Rem: confirm against the console when the key is created). */
export const DESCRIBE_MODEL = "claude-sonnet-5-5";
/** A rule is a few hundred tokens of JSON; this bounds a runaway answer. */
export const MAX_TOKENS = 600;
export const TIMEOUT_MS = 15_000;
/** The longest a 429's Retry-After is honoured before the one retry. */
const MAX_RETRY_WAIT_MS = 2_000;

/** The key, or null when the feature is off. */
export function anthropicKey(env: Record<string, string | undefined> = process.env): string | null {
  const k = env.ANTHROPIC_API_KEY?.trim();
  return k ? k : null;
}

/** Whether the Playlists page shows the entry and the route answers: a key, and not freeze. */
export function describeEnabled(mode: Mode, env: Record<string, string | undefined> = process.env): boolean {
  return anthropicKey(env) !== null && mode !== "freeze";
}

export type ModelAnswer =
  | { ok: true; input: unknown }
  | { ok: false; status: 502 | 504; error: string };

const UNREACHABLE = "The AI service didn't answer. Try again in a minute.";
const UNREADABLE = "The AI service sent something Lazy Boy couldn't read. Try again.";

class TimedOut extends Error {}
class Unreadable extends Error {}

/** One request; a 2xx's body is read under the same 15 s timer as its headers (finding 70291-9). */
async function once(body: string, key: string): Promise<{ res: Response; json?: unknown }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  // Ends a body read even if the stream never sees the abort.
  const aborted = new Promise<never>((_, reject) =>
    ctl.signal.addEventListener("abort", () => reject(new TimedOut()), { once: true }),
  );
  aborted.catch(() => {});
  try {
    const res = await fetch(MESSAGES_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": API_VERSION },
      body,
      signal: ctl.signal,
    });
    if (!res.ok) return { res };
    const json = await Promise.race([
      res.json().catch(() => {
        throw new Unreadable();
      }),
      aborted,
    ]);
    return { res, json };
  } catch (e) {
    if (ctl.signal.aborted) throw new TimedOut();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const retryable = (status: number) => status === 429 || status >= 500;

function retryWaitMs(res: Response): number {
  if (res.status !== 429) return 500;
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, MAX_RETRY_WAIT_MS) : 1_000;
}

/** One description → the model's candidate rule (unvalidated). */
export async function askForRule(text: string, today: string, key: string): Promise<ModelAnswer> {
  const body = JSON.stringify({
    model: DESCRIBE_MODEL,
    max_tokens: MAX_TOKENS,
    system: systemPrompt(today),
    tools: [RULE_TOOL],
    tool_choice: { type: "tool", name: RULE_TOOL.name },
    messages: [{ role: "user", content: text }],
  });
  let res: Response;
  let json: unknown;
  try {
    ({ res, json } = await once(body, key));
    if (retryable(res.status)) {
      await new Promise((r) => setTimeout(r, retryWaitMs(res)));
      ({ res, json } = await once(body, key));
    }
  } catch (e) {
    if (e instanceof TimedOut) return { ok: false, status: 504, error: "The AI service took too long. Try again." };
    if (e instanceof Unreadable) return { ok: false, status: 502, error: UNREADABLE };
    return { ok: false, status: 502, error: UNREACHABLE };
  }
  if (!res.ok) return { ok: false, status: 502, error: UNREACHABLE };
  const content = (json as { content?: unknown })?.content;
  const call = Array.isArray(content)
    ? content.find(
        (c): c is { input: unknown } =>
          typeof c === "object" && c !== null && c.type === "tool_use" && c.name === RULE_TOOL.name,
      )
    : undefined;
  if (!call) return { ok: false, status: 502, error: UNREADABLE };
  return { ok: true, input: call.input };
}
