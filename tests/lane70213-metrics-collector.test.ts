// Lane 70213 (hand mutants over the client shell). src/components/metrics-collector.tsx tells the
// collector (src/lib/metrics-client.ts) which route is on screen; no test imports it, so dropping
// setPage or its [pathname] dependency passes every test while every soft navigation's vitals and
// marks are filed under the first page. The collector carries no uid: /api/metrics files the rows
// under the session's uid. Calls MetricsCollector as a plain function across "renders" with a
// stand-in useEffect that reruns only when its dependencies change, as React does. Stubbed:
// next/navigation, setPage and startMetrics. No store, fetch or Spotify.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pathname: "/home",
  calls: [] as string[],
  lastDeps: undefined as unknown[] | undefined,
}));

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    // One effect in the component: rerun when any dependency changed since the last render.
    useEffect: (fn: () => void, deps?: unknown[]) => {
      const prev = h.lastDeps;
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]));
      h.lastDeps = deps;
      if (changed) fn();
    },
  };
});
vi.mock("next/navigation", () => ({ usePathname: () => h.pathname }));
vi.mock("@/lib/metrics-client", () => ({
  setPage: (p: string) => void h.calls.push(`setPage ${p}`),
  startMetrics: () => void h.calls.push("startMetrics"),
}));

const { MetricsCollector } = await import("@/components/metrics-collector");

const renderAt = (p: string) => {
  h.pathname = p;
  MetricsCollector();
};

beforeEach(() => {
  h.calls = [];
  h.lastDeps = undefined;
});

describe("70213: metrics-collector follows the route on screen", () => {
  // The order of the two calls is not held: startMetrics only registers observers whose reports
  // arrive later (web-vitals 6.1 defers through setTimeout or the load event), so either order files
  // the vitals under the page the same effect names (REPORT.md, mutant MC3).
  it("the first render names the loaded page and starts the collector", () => {
    renderAt("/home");
    expect([...h.calls].sort()).toEqual(["setPage /home", "startMetrics"]);
  });

  it("a soft navigation names the new page; a re-render on the same route names nothing", () => {
    renderAt("/home");
    renderAt("/home");
    renderAt("/playlists");
    expect(h.calls.filter((c) => c.startsWith("setPage"))).toEqual(["setPage /home", "setPage /playlists"]);
  });
});
