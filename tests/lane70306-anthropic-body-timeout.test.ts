// Lane 70306, finding 70291-9: askForRule's 15 s timeout must cover reading the answer's body,
// not only its headers. A scripted global fetch stands in for the model; no test reaches Anthropic.
//   - a 2xx whose json() never settles answers 504 after 15 s (first attempt, and the retry);
//   - control: a body that parses at once answers the rule and leaves no timer pending;
//   - control: a body that is not JSON still answers the plain 502.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askForRule, TIMEOUT_MS } from "@/lib/ai/anthropic";

const TOOL_INPUT = { source: { kind: "liked" }, limit: 10 };
const TIMED_OUT = { ok: false, status: 504, error: "The AI service took too long. Try again." };

/** A 2xx whose headers arrive at once and whose json() never settles, signal or not. */
const stalledBody = () =>
  ({ ok: true, status: 200, headers: new Headers(), json: () => new Promise<never>(() => {}) }) as unknown as Response;

const toolAnswer = () =>
  Response.json({ content: [{ type: "tool_use", id: "toolu_test", name: "playlist_rule", input: TOOL_INPUT }] });

let calls = 0;
function model(...answers: (() => Response)[]) {
  calls = 0;
  vi.stubGlobal("fetch", () => {
    calls++;
    return Promise.resolve(answers[Math.min(calls - 1, answers.length - 1)]());
  });
}

/** Starts askForRule and reports whether it has settled, without awaiting it. */
function start() {
  const box: { settled: boolean; value?: unknown } = { settled: false };
  const done = askForRule("liked songs over 6 minutes", "2026-12-10", "test-key").then((v) => {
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

describe("askForRule's timeout covers the body (70291-9)", () => {
  it("a 2xx whose body never arrives answers 504 after 15 s", async () => {
    model(stalledBody);
    const { box } = start();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(box.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(box.settled).toBe(true);
    expect(box.value).toEqual(TIMED_OUT);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the retry's body is under the same timeout", async () => {
    model(() => new Response("overloaded", { status: 529 }), stalledBody);
    const { box } = start();
    await vi.advanceTimersByTimeAsync(500 + TIMEOUT_MS + 1);
    expect(calls).toBe(2);
    expect(box.settled).toBe(true);
    expect(box.value).toEqual(TIMED_OUT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("control: a body that parses at once answers the rule and leaves no timer pending", async () => {
    model(toolAnswer);
    const { done } = start();
    expect(await done).toEqual({ ok: true, input: TOOL_INPUT });
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("control: a 2xx body that is not JSON still answers the plain 502", async () => {
    model(() => new Response("not json", { status: 200 }));
    const { done } = start();
    expect(await done).toEqual({
      ok: false,
      status: 502,
      error: "The AI service sent something Lazy Boy couldn't read. Try again.",
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
