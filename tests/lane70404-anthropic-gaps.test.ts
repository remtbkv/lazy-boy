// Lane 70404 (hand mutants over src/lib/ai/anthropic.ts): what leaves the server and how failures
// map, where the 70290 and 70306 tests never told HEAD apart from a mutant. A scripted global fetch
// stands in for the model, as in tests/lane70306-anthropic-body-timeout.test.ts; no test reaches
// Anthropic and the key is not real.
//   - the request goes to the Messages endpoint, with the date it was given and max_tokens 600;
//   - a 500 is retried (FEATURES.md: "one retry on 429 or 5xx"), after 500 ms;
//   - a 429's Retry-After is honoured up to 2 s, never longer;
//   - a non-2xx answers "didn't answer", not "couldn't read";
//   - only the playlist_rule tool call is taken as the rule.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askForRule } from "@/lib/ai/anthropic";
import { systemPrompt } from "@/lib/ai/prompt";

const TOOL_INPUT = { source: { kind: "liked" }, limit: 10 };
const UNREACHABLE = { ok: false, status: 502, error: "The AI service didn't answer. Try again in a minute." };
const UNREADABLE = { ok: false, status: 502, error: "The AI service sent something Lazy Boy couldn't read. Try again." };

const toolAnswer = (name = "playlist_rule") => () =>
  Response.json({ content: [{ type: "tool_use", id: "toolu_test", name, input: TOOL_INPUT }] });

let calls: { url: string; body: string }[] = [];
function model(...answers: (() => Response)[]) {
  calls = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), body: String(init.body) });
    return Promise.resolve(answers[Math.min(calls.length - 1, answers.length - 1)]());
  });
}

function start(today = "2026-12-10") {
  const box: { settled: boolean; value?: unknown } = { settled: false };
  const done = askForRule("liked songs over 6 minutes", today, "test-key").then((v) => {
    box.settled = true;
    box.value = v;
    return v;
  });
  return { box, done };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70404 what leaves: the endpoint and the body", () => {
  it("posts to the Messages endpoint (mutant A16)", async () => {
    model(toolAnswer());
    await start().done;
    expect(calls.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/messages"]);
  });

  it("the system prompt carries the date it was given, not the server's (mutant A2)", async () => {
    model(toolAnswer());
    await start("2031-02-03").done;
    expect(JSON.parse(calls[0].body).system).toBe(systemPrompt("2031-02-03"));
  });

  it("max_tokens is FEATURES.md's 600 (mutant A4)", async () => {
    model(toolAnswer());
    await start().done;
    expect(JSON.parse(calls[0].body).max_tokens).toBe(600);
  });
});

describe("70404 the one retry", () => {
  it("a 500 is retried once, 500 ms later (mutants A6, A9)", async () => {
    model(() => new Response("boom", { status: 500 }), toolAnswer());
    const { box } = start();
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toEqual({ ok: true, input: TOOL_INPUT });
  });

  it("a 429 asking for 60 s waits 2 s, no longer (mutant A10)", async () => {
    model(() => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }), toolAnswer());
    const { box } = start();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toEqual({ ok: true, input: TOOL_INPUT });
  });

  it("a 429 without a usable Retry-After waits 1 s (lane 70485, mutant H5)", async () => {
    model(() => new Response("slow down", { status: 429 }), toolAnswer());
    const { box } = start();
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toEqual({ ok: true, input: TOOL_INPUT });
  });
});

describe("70404 error mapping", () => {
  it("a 400 answers the didn't-answer 502, not the couldn't-read one (mutant A12)", async () => {
    model(() => new Response("bad", { status: 400 }));
    expect(await start().done).toEqual(UNREACHABLE);
    expect(calls).toHaveLength(1);
  });

  it("a retried 503 that fails again answers the didn't-answer 502 (mutant A12)", async () => {
    model(() => new Response("down", { status: 503 }));
    const { done } = start();
    await vi.advanceTimersByTimeAsync(500);
    expect(await done).toEqual(UNREACHABLE);
    expect(calls).toHaveLength(2);
  });

  it("a tool call under another name is not the rule (mutant A13)", async () => {
    model(toolAnswer("some_other_tool"));
    expect(await start().done).toEqual(UNREADABLE);
  });

  it("control: the playlist_rule call after a text block is the rule", async () => {
    model(() =>
      Response.json({
        content: [
          { type: "text", text: "Here you go." },
          { type: "tool_use", id: "toolu_test", name: "playlist_rule", input: TOOL_INPUT },
        ],
      }),
    );
    expect(await start().done).toEqual({ ok: true, input: TOOL_INPUT });
  });
});
