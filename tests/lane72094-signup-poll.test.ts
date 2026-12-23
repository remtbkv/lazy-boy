// Lane 72094, behavior 5's browser half: the waiting screen asks "/" again every 10 s while its tab
// is visible, and at once when the tab comes back, so Rem's approval replaces it without a reload;
// the approved screen's Connect form submits once, however often React runs its effect.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = () => void;
function fakeDoc(state: "visible" | "hidden") {
  const listeners = new Set<Listener>();
  return {
    visibilityState: state as DocumentVisibilityState,
    addEventListener: (type: string, l: Listener) => {
      if (type === "visibilitychange") listeners.add(l);
    },
    removeEventListener: (type: string, l: Listener) => {
      if (type === "visibilitychange") listeners.delete(l);
    },
    fire() {
      for (const l of listeners) l();
    },
    get listening() {
      return listeners.size;
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the waiting screen's poll", () => {
  it("refreshes every 10 s while visible: 0 at 9.9 s, 1 at 10 s, 3 at 30 s", async () => {
    const { startPendingPoll } = await import("@/lib/signup-poll");
    const doc = fakeDoc("visible");
    const refresh = vi.fn();
    startPendingPoll(refresh, doc as never);
    vi.advanceTimersByTime(9_900);
    expect(refresh).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(100);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("asks nothing while hidden, and once at once when the tab becomes visible", async () => {
    const { startPendingPoll } = await import("@/lib/signup-poll");
    const doc = fakeDoc("hidden");
    const refresh = vi.fn();
    startPendingPoll(refresh, doc as never);
    vi.advanceTimersByTime(60_000);
    expect(refresh).toHaveBeenCalledTimes(0);
    doc.visibilityState = "visible";
    doc.fire();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("the stop ends the timer and the listener", async () => {
    const { startPendingPoll } = await import("@/lib/signup-poll");
    const doc = fakeDoc("visible");
    const refresh = vi.fn();
    const stop = startPendingPoll(refresh, doc as never);
    expect(doc.listening).toBe(1);
    stop();
    vi.advanceTimersByTime(60_000);
    doc.fire();
    expect(refresh).toHaveBeenCalledTimes(0);
    expect(doc.listening).toBe(0);
  });
});

describe("the approved screen's sign-in", () => {
  it("submits once across two effect runs, and not at all without a form", async () => {
    const { submitOnce } = await import("@/lib/signup-poll");
    const form = { requestSubmit: vi.fn() };
    const sent = { current: false };
    submitOnce(form, sent);
    submitOnce(form, sent);
    expect(form.requestSubmit).toHaveBeenCalledTimes(1);
    const none = { current: false };
    submitOnce(null, none);
    expect(none.current).toBe(false);
  });
});
