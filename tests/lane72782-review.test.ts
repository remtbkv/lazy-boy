// Lane 72782's review of fix/72767-menu-touch at c1a55b39: two findings, red on that head, fixed in
// lane 72784.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ slots: [] as { v?: unknown; ref?: { current: unknown } }[], i: 0, layout: [] as (() => unknown)[] }));
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  useTransition: () => [false, () => {}],
  useEffect: () => {},
  useLayoutEffect: (fn: () => unknown) => void H.layout.push(fn),
  useRef: (v: unknown) => (H.slots[H.i++] ??= { ref: { current: v } }).ref,
  useState: (v: unknown) => {
    const s = (H.slots[H.i++] ??= { v });
    return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
  },
}));
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/app/(app)/friends/actions", () => ({}));
vi.mock("@/components/queue-for-friend", () => ({ QueueForFriend: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/toast", () => ({ toast: {} }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { TrackContextMenu, armMenuClosers } = await import("@/components/track-context-menu");

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(H, { slots: [], i: 0, layout: [] });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: false }) }));
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The rows hand the menu the finger's point, and it places itself clear of it.
it.each([300, 480, 560, 700, 740])("finding 1: a second tap at the same place (250, %i) lands outside the placed menu", (y) => {
  const box = { width: 165, height: 361 }; // the owner's menu with two friends, measured at 390x844
  const props = { track: { id: "a", uri: "u", title: "A", artist: "B" }, x: 250, y, onClose: () => {} } as never;
  const draw = () => ((H.i = 0), TrackContextMenu(props) as unknown as { props: { style: { left: number; top: number } } });
  draw();
  H.slots.find((s) => s.ref)!.ref!.current = { getBoundingClientRect: () => box };
  H.layout[0]();
  const { left, top } = draw().props.style;
  const inside = 250 >= left && 250 <= left + box.width && y >= top && y <= top + box.height;
  expect(inside).toBe(false);
});

it("finding 2: a press that renders the page again still closes the menu with its click", () => {
  let closed = 0;
  let off = armMenuClosers(() => void closed++);
  vi.advanceTimersByTime(16);
  // Focus on Home's search box renders DenHome: a new onClose, so the effect disarms and arms again.
  window.addEventListener("mousedown", () => {
    off();
    off = armMenuClosers(() => void closed++);
  });
  // A phone sends mousedown, focus and click for one tap in the same task, before the next frame.
  for (const t of ["pointerdown", "mousedown", "click"]) window.dispatchEvent(new Event(t, { cancelable: true }));
  expect(closed).toBe(1);
});
